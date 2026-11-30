/**
 * The JSON-RPC session: ids, the pending table, the handshake and the deadlines.
 *
 * One session per connection. It owns the parts of the protocol that are the
 * same for any transport — a request takes the next integer id, a response is
 * matched by id, a response with an id nobody asked for is dropped, a request
 * *from* the server is answered or refused — so a transport only has to move
 * bytes.
 *
 * Three decisions live here because they are protocol, not transport:
 *
 * - **The handshake is legacy and one-shot.** `initialize` with
 *   `protocolVersion: "2025-11-25"`, then `notifications/initialized`, then
 *   `tools/list`. A server that echoes a date this client knows is fine; a date
 *   *newer* than 2025-11-25 is accepted in legacy framing with one warning,
 *   because the server accepted our `initialize` and refusing would break every
 *   server released after us; anything older or unparseable is `E_VERSION`,
 *   never guessed and never retried.
 * - **`capabilities: {}` is a promise.** `ping` is answered; `roots/list`,
 *   `sampling/createMessage`, `elicitation/create` and anything unknown are
 *   refused `-32601`, so no server can reach a model, a filesystem model or a
 *   person through this connection.
 * - **A call timeout kills; a list timeout does not.** A `tools/call` that
 *   expired may have mutated something, and a second call on a half-finished
 *   server is worse than a restart, so it sends `notifications/cancelled`, waits
 *   one more second for the answer anyway, and only then kills. A slow
 *   `tools/list` is just slow, and re-listing is cheap.
 *
 * @module @z1/mcp/session
 */

import type { Json } from '@z1/node'
import { PROCESS_KILL_GRACE_MS } from '@z1/node-host'

import type { McpServerSpec } from './config.ts'
import { McpError } from './errors.ts'
import { MAX_FRAME_BYTES } from './framing.ts'
import { silentMcpLog, type McpLog } from './log.ts'
import { createStdioTransport, type StdioTransport, type TransportExit } from './stdio.ts'

/** `clientInfo.name` on the wire. */
export const MCP_CLIENT_NAME = 'z1'

/**
 * `clientInfo.version` on the wire.
 *
 * A constant of this package, not a guess at the host's version: the server
 * records what talked to it, and `0.1.0` is what the accepted handshake shows.
 */
export const MCP_CLIENT_VERSION = '0.1.0'

/**
 * The legacy versions this client can speak, newest first.
 *
 * `initialize` always offers {@link MCP_PROTOCOL_VERSION}. Asking for the newest
 * is the only request that cannot end in a version older than we could have had:
 * a server echoes what it knows and clamps what it does not, so there is no
 * second attempt with a lower date. Negotiation is the server's reply, not a
 * client retry loop.
 */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]

/** The version offered in `initialize`. */
export const MCP_PROTOCOL_VERSION = '2025-11-25'

/** The oldest date this client will run against. */
export const OLDEST_SUPPORTED_VERSION = '2024-11-05'

/** How long a cancelled call is given to answer before the child is killed. */
export const CANCEL_GRACE_MS = 1_000

/** What a successful handshake tells the rest of the package. */
export interface McpHandshake {
  /** What the server answered, which is not always what we asked. */
  readonly protocolVersion: string
  readonly serverInfo: { readonly name: string; readonly version: string }
  readonly capabilities: Record<string, Json>
  /** True when the server answered a date newer than this client knows. */
  readonly newerThanClient: boolean
  /** True when the server said it will send `notifications/tools/list_changed`. */
  readonly toolsListChanged: boolean
}

/** One `tools/list` page, exactly as the server sent it. */
export interface McpListPage {
  readonly tools: readonly unknown[]
  readonly nextCursor: string | undefined
}

export interface McpSessionOptions {
  readonly spec: McpServerSpec
  readonly log?: McpLog
  /** Host environment for `${env:NAME}` and `envAllow`; defaults to `process.env`. */
  readonly env?: Record<string, string | undefined>
  readonly platform?: NodeJS.Platform
  /** `notifications/tools/list_changed`: the catalog is stale. */
  readonly onToolsChanged?: () => void
  /**
   * The connection is gone, once, with why.
   *
   * `exit`/`frame` are failures the supervisor counts; `dispose`/`shutdown` are
   * the host stopping it and are not.
   */
  readonly onClosed?: (reason: 'exit' | 'dispose' | 'shutdown' | 'frame', message: string) => void
}

type PendingKind = 'initialize' | 'request'

interface PendingRequest {
  readonly kind: PendingKind
  readonly method: string
  readonly id: number
  /** `mcp.<server>.<tool>`, so a failure names what the model asked for. */
  readonly publicName?: string
  readonly resolve: (value: Json) => void
  readonly reject: (error: Error) => void
  timer?: NodeJS.Timeout
}

/**
 * A live, initialized conversation with one server.
 *
 * Created by {@link McpSession.open}, which spawns the transport and runs the
 * handshake: a half-open session is never handed to a caller.
 */
export class McpSession {
  readonly server: string
  readonly #spec: McpServerSpec
  readonly #log: McpLog
  readonly #transport: StdioTransport
  readonly #onToolsChanged: (() => void) | undefined
  readonly #onClosed: McpSessionOptions['onClosed']
  readonly #pending = new Map<number, PendingRequest>()
  #nextId = 0
  #handshake: McpHandshake | undefined
  #closed = false
  #closedNotified = false
  /** The error every request fails with once the child is gone. */
  #dead: Error | undefined

  private constructor(options: McpSessionOptions, transport: StdioTransport) {
    this.server = options.spec.name
    this.#spec = options.spec
    this.#log = options.log ?? silentMcpLog
    this.#transport = transport
    this.#onToolsChanged = options.onToolsChanged
    this.#onClosed = options.onClosed
  }

  /**
   * Spawn the server and run the handshake.
   *
   * Every failure is an `McpError` whose message a model or a person can act on,
   * and the child is already gone by the time this rejects.
   */
  static async open(options: McpSessionOptions): Promise<McpSession> {
    const spec = options.spec
    if (spec.type === 'http') {
      throw new McpError(
        'E_UNSUPPORTED',
        `mcp: server "${spec.name}" is an http server; this build speaks stdio only`,
        { server: spec.name },
      )
    }

    const holder: { session?: McpSession } = {}
    const transport = await createStdioTransport({
      server: spec.name,
      spec,
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      handlers: {
        message: (message) => holder.session?.receive(message),
        overflow: (bytes) => holder.session?.failOverflow(bytes),
        exit: (exit) => holder.session?.failExit(exit),
        unparsed: () => {},
      },
    })

    const session = new McpSession(options, transport)
    holder.session = session
    try {
      await session.initialize()
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  /** What the server answered, once {@link McpSession.open} succeeded. */
  get handshake(): McpHandshake {
    if (this.#handshake === undefined) throw new Error('session is not initialized')
    return this.#handshake
  }

  /** True once nothing more can be sent. */
  get closed(): boolean {
    return this.#closed
  }

  /** The pid of the child, when there is one. */
  get pid(): number | undefined {
    return this.#transport.pid
  }

  /** Retained stderr, for a message or `z1 mcp status --stderr`. */
  get stderrText(): string {
    return this.#transport.stderr.text
  }

  /** How many characters fell off the front of the stderr ring. */
  get stderrDropped(): number {
    return this.#transport.stderr.dropped
  }

  /**
   * `initialize` → `notifications/initialized`.
   *
   * Ids are handed out here, so this is always id 1 and `tools/list` is id 2. A
   * second call on a live connection is a programming error, not a protocol
   * message: the handshake happens once.
   */
  async initialize(): Promise<McpHandshake> {
    if (this.#handshake !== undefined) return this.#handshake
    const startMs = this.#spec.timeouts.startMs
    const reply = await this.#request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: MCP_CLIENT_NAME, version: MCP_CLIENT_VERSION },
    }, startMs)

    const version = reply['protocolVersion']
    if (typeof version !== 'string' || version === '') {
      throw new McpError(
        'E_VERSION',
        `mcp: server "${this.server}" answered initialize without a protocolVersion ` +
          `(asked ${MCP_PROTOCOL_VERSION}); this client speaks ${speakable()}`,
        { server: this.server },
      )
    }

    let newerThanClient = false
    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      if (isDate(version) && version > MCP_PROTOCOL_VERSION) {
        // The server accepted our handshake, so it speaks the handshake. Refusing
        // would break every server released after this client.
        newerThanClient = true
        this.#log(
          'warn',
          `mcp: server "${this.server}" answered protocol ${version}, which is newer than this ` +
            `client (${MCP_PROTOCOL_VERSION}); continuing with the legacy handshake`,
        )
      } else {
        throw new McpError(
          'E_VERSION',
          `mcp: server "${this.server}" answered protocol ${JSON.stringify(version)} ` +
            `(asked ${MCP_PROTOCOL_VERSION}); this client speaks ${speakable()}`,
          { server: this.server },
        )
      }
    }

    const serverInfo = reply['serverInfo']
    const info = isRecord(serverInfo)
      ? {
          name: typeof serverInfo['name'] === 'string' ? serverInfo['name'] : 'unknown',
          version: typeof serverInfo['version'] === 'string' ? serverInfo['version'] : 'unknown',
        }
      : { name: 'unknown', version: 'unknown' }
    const capabilities = isRecord(reply['capabilities']) ? reply['capabilities'] : {}
    const tools = capabilities['tools']

    this.#handshake = {
      protocolVersion: version,
      serverInfo: info,
      capabilities,
      newerThanClient,
      toolsListChanged: isRecord(tools) && tools['listChanged'] === true,
    }

    // Sent only after a successful `initialize` result: a server that errored
    // never sees it, and it carries no id and no params, exactly as in the
    // transcript.
    this.#notify('notifications/initialized')
    return this.#handshake
  }

  /** One page of `tools/list`; `cursor` resumes a paginated catalog. */
  async listPage(
    cursor: string | undefined,
    listMs: number = this.#spec.timeouts.listMs,
  ): Promise<McpListPage> {
    const reply = await this.#request(
      'tools/list',
      cursor === undefined ? {} : { cursor },
      listMs,
    )
    const tools = reply['tools']
    const next = reply['nextCursor']
    return {
      tools: Array.isArray(tools) ? tools : [],
      nextCursor: typeof next === 'string' && next !== '' ? next : undefined,
    }
  }

  /**
   * One `tools/call`.
   *
   * On expiry: `notifications/cancelled`, then {@link CANCEL_GRACE_MS} for a
   * reply that would cancel the kill, then the child is stopped and
   * `E_CALL_TIMEOUT` is thrown. `isError: true` is mapped by the caller: the
   * result object is returned as the server sent it.
   */
  async callTool(
    tool: string,
    args: Json,
    callMs: number,
    publicName: string,
  ): Promise<Record<string, Json>> {
    if (this.#closed) throw this.#deadError(`tools/call`, publicName)
    const { id, reply } = this.#start('tools/call', publicName)
    if (
      !this.#transport.send({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      })
    ) {
      const dead = this.#deadError('tools/call', publicName)
      this.#settle(id, dead)
      throw dead
    }

    const outcome = await Promise.race([
      reply.then((value) => ({ kind: 'reply' as const, value })),
      delay(callMs).then(() => ({ kind: 'timeout' as const })),
    ])
    if (outcome.kind === 'reply') return asResult(outcome.value, publicName, this.server)

    // The call may have mutated something, so this transport is not reused. Ask
    // the server to stop first, and take a late answer if it arrives anyway.
    this.#transport.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: {
        requestId: id,
        reason: `z1: tools/call exceeded ${String(callMs)} ms`,
      },
    })
    const late = await Promise.race([
      reply.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      delay(CANCEL_GRACE_MS).then(() => undefined),
    ])
    if (late !== undefined && late.ok) {
      // A response inside the grace window cancels the kill.
      this.#pending.delete(id)
      return asResult(late.value, publicName, this.server)
    }

    const tail = this.#stderrTail()
    this.#pending.delete(id)
    await this.close()
    throw new McpError(
      'E_CALL_TIMEOUT',
      `${publicName} timed out after ${String(callMs)} ms; sent notifications/cancelled and ` +
        `killed server "${this.server}".${tail === '' ? '' : ` stderr: ${tail}`}`,
      { server: this.server, tool: publicName },
    )
  }

  /** Stop the child and reject everything still pending. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) {
      await this.#transport.dispose()
      return
    }
    this.#closed = true
    this.#dead ??= new McpError('E_SHUTDOWN', `mcp: server "${this.server}" was shut down`, {
      server: this.server,
    })
    this.#notifyClosed('shutdown', this.#dead.message)
    await this.#transport.dispose()
    this.#failAll(this.#dead)
  }

  // --- incoming ------------------------------------------------------------

  /** One parsed message from the transport. */
  receive(message: unknown): void {
    if (!isRecord(message)) {
      this.#log('debug', `mcp.${this.server}: dropped a message that is not an object`)
      return
    }
    const method = message['method']
    if (typeof method === 'string') {
      const id = message['id']
      if (typeof id === 'number') this.#answerServerRequest(id, method)
      else this.#handleNotification(method)
      return
    }

    const id = message['id']
    if (typeof id !== 'number') {
      this.#log('debug', `mcp.${this.server}: dropped a response with no usable id`)
      return
    }
    const pending = this.#pending.get(id)
    if (pending === undefined) {
      // A server cannot answer a request we did not make.
      this.#log('debug', `mcp.${this.server}: dropped a response with unknown id ${String(id)}`)
      return
    }

    const hasResult = Object.hasOwn(message, 'result')
    const hasError = Object.hasOwn(message, 'error')
    if (hasResult && hasError) {
      this.#settle(
        id,
        new McpError(
          'E_PROTOCOL',
          `mcp: server "${this.server}" sent both a result and an error (id ${String(id)})`,
          { server: this.server },
        ),
      )
      return
    }
    if (hasError) {
      this.#settle(id, this.#rpcError(pending, message['error']))
      return
    }
    if (!hasResult) {
      this.#settle(
        id,
        new McpError(
          'E_PROTOCOL',
          `mcp: server "${this.server}" sent a message with neither result nor error ` +
            `(id ${String(id)})`,
          { server: this.server },
        ),
      )
      return
    }
    this.#settle(id, undefined, message['result'] as Json)
  }

  /** One stdout line exceeded the frame cap; §B.6 says the connection dies. */
  failOverflow(bytes: number): void {
    const error = new McpError(
      'E_FRAME_TOO_LARGE',
      `mcp: server "${this.server}" wrote a ${String(bytes)}-byte line, over the ` +
        `${String(MAX_FRAME_BYTES)}-byte frame limit; killed it`,
      { server: this.server },
    )
    this.#closed = true
    this.#dead ??= error
    this.#notifyClosed('frame', error.message)
    this.#failAll(error)
  }

  /** The child exited. Rejects everything pending with the reason it ended. */
  failExit(exit: TransportExit): void {
    this.#closed = true
    this.#dead ??=
      exit.reason === 'dispose'
        ? new McpError('E_SHUTDOWN', `mcp: server "${this.server}" was stopped`, {
            server: this.server,
          })
        : new McpError('E_EXIT', `mcp: server "${this.server}" exited (${exitDescription(exit)})`, {
            server: this.server,
          })
    this.#notifyClosed(
      exit.reason === 'dispose' ? 'dispose' : 'exit',
      this.#dead.message,
    )
    this.#failAll(this.#dead)
  }

  // --- internals -----------------------------------------------------------

  #notifyClosed(reason: 'exit' | 'dispose' | 'shutdown' | 'frame', message: string): void {
    if (this.#closedNotified) return
    this.#closedNotified = true
    this.#onClosed?.(reason, message)
  }

  #answerServerRequest(id: number, method: string): void {
    if (method === 'ping') {
      this.#transport.send({ jsonrpc: '2.0', id, result: {} })
      return
    }
    // `roots/list`, `sampling/createMessage`, `elicitation/create`, anything
    // else: `capabilities: {}` said we do not have it.
    this.#log('warn', `mcp.${this.server}: refused a "${method}" request from the server`)
    this.#transport.send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })
  }

  #handleNotification(method: string): void {
    if (method === 'notifications/tools/list_changed') {
      this.#log('debug', `mcp.${this.server}: tools changed`)
      this.#onToolsChanged?.()
      return
    }
    // Logging, progress, resources and prompts are not surfaced by this item:
    // logged and dropped, never answered.
    this.#log('debug', `mcp.${this.server}: ignored "${method}"`)
  }

  #notify(method: string): void {
    this.#transport.send({ jsonrpc: '2.0', method })
  }

  /**
   * Reserve the next id and the promise that will answer it.
   *
   * The promise is created with a handled rejection: a request that is later
   * abandoned by a timeout must not surface as an unhandled rejection in the
   * host's process.
   */
  #start(method: string, publicName?: string): { id: number; reply: Promise<Json> } {
    this.#nextId += 1
    const id = this.#nextId
    let resolve: (value: Json) => void = () => {}
    let reject: (error: Error) => void = () => {}
    const reply = new Promise<Json>((res, rej) => {
      resolve = res
      reject = rej
    })
    void reply.catch(() => {})
    const entry: PendingRequest = {
      kind: method === 'initialize' ? 'initialize' : 'request',
      method,
      id,
      resolve,
      reject,
      ...(publicName === undefined ? {} : { publicName }),
    }
    this.#pending.set(id, entry)
    return { id, reply }
  }

  /**
   * Send one request and await its result.
   *
   * The timer is per request, never shared: two calls in flight have two
   * deadlines, and one slow page must not cancel the other.
   */
  async #request(method: string, params: Json, timeoutMs: number): Promise<Record<string, Json>> {
    if (this.#closed) throw this.#deadError(method)
    const { id, reply } = this.#start(method)
    const entry = this.#pending.get(id)
    if (entry !== undefined) {
      entry.timer = setTimeout(() => {
        this.#onTimeout(id, timeoutMs)
      }, timeoutMs)
      entry.timer.unref?.()
    }
    if (!this.#transport.send({ jsonrpc: '2.0', id, method, params })) {
      const dead = this.#deadError(method)
      this.#settle(id, dead)
      throw dead
    }
    const result = await reply
    return isRecord(result) ? result : {}
  }

  /** The deadline for one request, mapped to the code its method deserves. */
  #onTimeout(id: number, timeoutMs: number): void {
    const pending = this.#pending.get(id)
    if (pending === undefined) return
    if (pending.kind === 'initialize') {
      const tail = this.#stderrTail()
      this.#pending.delete(id)
      pending.reject(
        new McpError(
          'E_INIT_TIMEOUT',
          `mcp: server "${this.server}" did not answer initialize within ${String(timeoutMs)} ms; ` +
            `killed it (SIGTERM, then SIGKILL after ${String(PROCESS_KILL_GRACE_MS)} ms).` +
            `${tail === '' ? '' : ` stderr: ${tail}`}`,
          { server: this.server },
        ),
      )
      // §B.5: the child is killed, so a retry starts from a clean process.
      void this.close()
      return
    }
    this.#settle(
      id,
      new McpError(
        'E_LIST_TIMEOUT',
        `mcp: server "${this.server}" did not answer ${pending.method} within ${String(timeoutMs)} ms; ` +
          `the server is still running`,
        { server: this.server },
      ),
    )
  }

  #settle(id: number, error?: Error, value?: Json): void {
    const pending = this.#pending.get(id)
    if (pending === undefined) return
    this.#pending.delete(id)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    if (error !== undefined) pending.reject(error)
    else pending.resolve(value ?? null)
  }

  #failAll(error: Error): void {
    const entries = [...this.#pending.values()]
    this.#pending.clear()
    for (const entry of entries) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.reject(this.#perExit(entry, error))
    }
  }

  /** The message one request that was in flight when the child died shows. */
  #perExit(entry: PendingRequest, fallback: Error): Error {
    if (entry.kind === 'initialize') return fallback
    if (entry.method !== 'tools/call' && entry.method !== 'tools/list') return fallback
    const tail = this.#stderrTail()
    const phrase = exitPhrase(this.server, this.#transport.exit, entry.method, entry.id)
    const message =
      entry.publicName === undefined
        ? `mcp: ${phrase}${tail === '' ? '' : `. stderr: ${tail}`}`
        : `${entry.publicName} failed: ${phrase}${tail === '' ? '' : `. stderr: ${tail}`}`
    return new McpError('E_EXIT', message, {
      server: this.server,
      ...(entry.publicName === undefined ? {} : { tool: entry.publicName }),
    })
  }

  /** A JSON-RPC error reply, dressed for the method that asked. */
  #rpcError(pending: PendingRequest, error: unknown): McpError {
    const record = isRecord(error) ? error : {}
    const detail = typeof record['message'] === 'string' ? record['message'] : 'no message'
    const code = typeof record['code'] === 'number' ? record['code'] : 'unknown code'
    if (pending.kind === 'initialize') {
      return new McpError(
        'E_VERSION',
        `mcp: server "${this.server}" refused initialize: ${detail} (JSON-RPC ${String(code)}); ` +
          `this client speaks ${speakable()}`,
        { server: this.server },
      )
    }
    const subject = pending.publicName ?? `mcp: server "${this.server}" ${pending.method}`
    return new McpError('E_RPC', `${subject} failed: ${detail} (JSON-RPC ${String(code)})`, {
      server: this.server,
      ...(pending.publicName === undefined ? {} : { tool: pending.publicName }),
    })
  }

  #deadError(method: string, publicName?: string): Error {
    const dead = this.#dead
    if (dead !== undefined) return dead
    const subject = publicName ?? method
    return new McpError('E_EXIT', `${subject} failed: server "${this.server}" is not running`, {
      server: this.server,
      ...(publicName === undefined ? {} : { tool: publicName }),
    })
  }

  /** At most three non-empty stderr lines, 400 characters, taken from the end. */
  #stderrTail(): string {
    return this.#transport.stderr.tail()
  }
}

// --- helpers ---------------------------------------------------------------

/** The versions every `E_VERSION` message ends with, written once. */
function speakable(): string {
  return '2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05'
}

/** `YYYY-MM-DD`, the only shape a protocol version may take. */
function isDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
}

function isRecord(value: unknown): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `code 1` / `signal SIGKILL`, the parenthetical half of an exit. */
function exitDescription(exit: TransportExit): string {
  if (exit.code !== null) return `code ${String(exit.code)}`
  if (exit.signal !== null) return `signal ${exit.signal}`
  return 'no exit code'
}

/** `server "fs" exited (code 1) before answering tools/call (id 7)`. */
function exitPhrase(
  server: string,
  exit: TransportExit | undefined,
  method: string,
  id: number,
): string {
  const how = exit === undefined ? 'exited' : `exited (${exitDescription(exit)})`
  return `server "${server}" ${how} before answering ${method} (id ${String(id)})`
}

/** A `tools/call` result; anything that is not an object is a broken server. */
function asResult(value: Json, publicName: string, server: string): Record<string, Json> {
  if (!isRecord(value)) {
    throw new McpError(
      'E_PROTOCOL',
      `mcp: server "${server}" answered ${publicName} with ${describe(value)}, not a result object`,
      { server, tool: publicName },
    )
  }
  return value
}

function describe(value: Json): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return typeof value === 'string' ? JSON.stringify(value.slice(0, 40)) : typeof value
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}
