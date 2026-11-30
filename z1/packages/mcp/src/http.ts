/**
 * The Streamable HTTP transport: one POST per JSON-RPC message.
 *
 * `type: "http"` is a server already running somewhere, so this transport has no
 * child to spawn, no process group to signal and no restart ladder — what it has
 * instead is a URL, a set of headers and, after `initialize`, a session id the
 * server minted and expects back on every later request. Three things follow
 * from that and are the whole design:
 *
 * 1. **A response body is the reply.** A POST either carries a
 *    `application/json` body or a `text/event-stream` one (§B.6); both are read
 *    here and handed to the session as ordinary JSON-RPC messages, so the
 *    session's pending table, its ids and its deadlines stay the one
 *    implementation. The SSE reader takes the first message that answers our id
 *    and cancels the stream: no resumability, no `Last-Event-ID`, no GET stream,
 *    because nothing in this build reconnects.
 * 2. **The deadline aborts, it does not kill.** The session owns the timer and
 *    passes an `AbortSignal`; an aborted POST is a request that stopped, not a
 *    server that died, so the session stays usable and the next call reuses it.
 * 3. **A failure is a message a person can act on.** `401`/`403` names the
 *    `headers` field (there is no OAuth and no refresh), `404` with a session id
 *    is `E_SESSION_EXPIRED`, anything else names the status and quotes a bounded,
 *    sanitised excerpt of what the server said.
 *
 * The body of every non-2xx answer is kept, bounded and sanitised, in the same
 * {@link StderrRing} the stdio transport uses, so `z1 mcp status --stderr` and
 * the quoted half of an error message mean the same thing for both transports.
 *
 * @module @z1/mcp/http
 */

import { StringDecoder } from 'node:string_decoder'

import { interpolateEnv, type McpServerSpec } from './config.ts'
import { McpError } from './errors.ts'
import { MAX_FRAME_BYTES } from './framing.ts'
import { silentMcpLog, type McpLog } from './log.ts'
import { StderrRing } from './stdio.ts'
import { sanitizeText } from './text.ts'

/** The header a Streamable HTTP server mints on `initialize` and expects back. */
export const MCP_SESSION_ID_HEADER = 'mcp-session-id'

/** The header that announces which protocol version later requests speak. */
export const MCP_PROTOCOL_VERSION_HEADER = 'mcp-protocol-version'

/** How much of a server's own error body is kept, in characters. */
export const HTTP_DIAGNOSTIC_CHARS = 8_192

/** How long shutdown waits for the server to accept the `DELETE`. */
export const HTTP_DELETE_TIMEOUT_MS = 2_000

/** What one `send` may be told; the session's deadline arrives as a signal. */
export interface HttpSendOptions {
  /** Aborted when the request's deadline expires, so the socket does not linger. */
  readonly signal?: AbortSignal
}

export interface HttpTransportOptions {
  readonly server: string
  readonly spec: McpServerSpec
  /** One parsed JSON-RPC message from a response body. */
  readonly handlers: { message(message: unknown): void }
  readonly log?: McpLog
  /** Host environment for `${env:NAME}` in `headers`. */
  readonly env?: Record<string, string | undefined>
  /** Injected so a test can count requests; defaults to the global `fetch`. */
  readonly fetch?: typeof globalThis.fetch
}

/**
 * Build the transport for one `type: "http"` server.
 *
 * Nothing is awaited here: a URL and a header set are known from the config. A
 * `${env:NAME}` in `headers` that the host does not have throws
 * `McpConfigError` now, before a byte is sent, which is the same "a missing
 * variable is a start error" rule a stdio server's `env` follows.
 */
export function createHttpTransport(options: HttpTransportOptions): HttpTransport {
  return new HttpTransport(options)
}

/** The live connection to one Streamable HTTP server. */
export class HttpTransport {
  readonly server: string
  readonly kind = 'http' as const
  /** Bounded, sanitised diagnostics: the tails of non-2xx bodies. */
  readonly stderr = new StderrRing(HTTP_DIAGNOSTIC_CHARS)
  readonly #url: string
  readonly #headers: Readonly<Record<string, string>>
  readonly #handlers: HttpTransportOptions['handlers']
  readonly #log: McpLog
  readonly #fetch: typeof globalThis.fetch
  readonly #inflight = new Set<AbortController>()
  #sessionId: string | undefined
  #protocolVersion: string | undefined
  #closed = false
  #disposing: Promise<void> | undefined

  constructor(options: HttpTransportOptions) {
    this.server = options.server
    this.#url = options.spec.url ?? ''
    if (this.#url === '') {
      // Config validation refuses this, so it can only arrive from a spec built
      // in code; it is still a config mistake, never a server that failed.
      throw new McpError(
        'E_UNSUPPORTED',
        `mcp: server "${options.server}" is an http server with no "url"`,
        { server: options.server },
      )
    }
    this.#handlers = options.handlers
    this.#log = options.log ?? silentMcpLog
    this.#fetch = options.fetch ?? fetch
    const env = options.env ?? process.env
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(options.spec.headers)) {
      headers[name] = interpolateEnv(value, env, {
        server: options.server,
        field: `headers.${name}`,
      })
    }
    this.#headers = headers
  }

  /** A server in a URL has no process; the session records nothing. */
  get pid(): undefined {
    return undefined
  }

  /** There is no child to have exited. */
  get exit(): undefined {
    return undefined
  }

  /** True once nothing more may be sent. */
  get closed(): boolean {
    return this.#closed
  }

  /** The id the server minted on `initialize`, when it minted one. */
  get sessionId(): string | undefined {
    return this.#sessionId
  }

  /**
   * The version the handshake settled on.
   *
   * Sent as `mcp-protocol-version` on every request after `initialize`: the
   * server answered with the version it will speak, and a client that announces
   * the version it *asked* for would misdate a server that clamped.
   */
  setProtocolVersion(version: string): void {
    this.#protocolVersion = version
  }

  /**
   * Send one JSON-RPC message.
   *
   * Resolves `false` when the message never left (the transport is closed, or
   * the caller's deadline aborted it — the caller already has the timeout and
   * does not need a second error). A server that answered with a failure rejects
   * with the `McpError` for it. A notification carries no id, and its answer is
   * only ever an acknowledgement.
   */
  async send(message: unknown, options: HttpSendOptions = {}): Promise<boolean> {
    if (this.#closed) return false
    const record = isRecord(message) ? message : {}
    const method = typeof record['method'] === 'string' ? record['method'] : 'unknown'
    const id = typeof record['id'] === 'number' ? record['id'] : undefined

    const controller = new AbortController()
    this.#inflight.add(controller)
    const abort = () => {
      controller.abort()
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) abort()
      else options.signal.addEventListener('abort', abort, { once: true })
    }

    try {
      const response = await this.#fetch(this.#url, {
        method: 'POST',
        headers: this.#requestHeaders(method),
        body: JSON.stringify(message),
        signal: controller.signal,
        // A redirect would replay a JSON-RPC call against another address
        // (and `fetch` turns a 301/302 POST into a GET anyway), so a 3xx is
        // reported as the status it is instead of being followed.
        redirect: 'manual',
      })
      const sessionId = response.headers.get(MCP_SESSION_ID_HEADER)
      if (sessionId !== null && sessionId !== '') this.#sessionId = sessionId
      if (response.status < 200 || response.status > 299) {
        throw await this.#statusError(response, method)
      }
      await this.#readBody(response, method, id)
      return true
    } catch (error) {
      if (isAbort(error)) {
        this.#log('debug', `mcp.${this.server}: aborted ${sanitizeText(method, 64)} after its deadline`)
        return false
      }
      if (error instanceof McpError) throw error
      throw new McpError(
        'E_HTTP_REQUEST',
        `mcp: server "${this.server}" could not be reached: ${describeFetchError(error)}`,
        { server: this.server, cause: error },
      )
    } finally {
      options.signal?.removeEventListener('abort', abort)
      this.#inflight.delete(controller)
    }
  }

  /**
   * Stop the connection: abort what is in flight, then `DELETE` the session.
   *
   * Best effort by construction — a server that will not accept the `DELETE`
   * must not turn `runtime.close()` into a failure — and idempotent, so the
   * supervisor's `stop()` and `dispose()` can both call it.
   */
  async dispose(): Promise<void> {
    this.#disposing ??= this.#close()
    await this.#disposing
  }

  async #close(): Promise<void> {
    this.#closed = true
    for (const controller of this.#inflight) controller.abort()
    this.#inflight.clear()
    this.stderr.end()
    const sessionId = this.#sessionId
    this.#sessionId = undefined
    if (sessionId === undefined) return

    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort()
    }, HTTP_DELETE_TIMEOUT_MS)
    timer.unref?.()
    try {
      const headers: Record<string, string> = { ...this.#headers, [MCP_SESSION_ID_HEADER]: sessionId }
      if (this.#protocolVersion !== undefined) {
        headers[MCP_PROTOCOL_VERSION_HEADER] = this.#protocolVersion
      }
      await this.#fetch(this.#url, { method: 'DELETE', headers, signal: controller.signal })
      this.#log('debug', `mcp.${this.server}: ended session ${sanitizeText(sessionId, 64)}`)
    } catch {
      // A server that never answers the DELETE still has its own idle timeout;
      // this is the courtesy call §B.6 asks for, not a shutdown barrier.
      this.#log('debug', `mcp.${this.server}: the DELETE was not answered`)
    } finally {
      clearTimeout(timer)
    }
  }

  /** The three headers the transport owns, plus whatever `headers` carried. */
  #requestHeaders(method: string): Record<string, string> {
    // The transport's own headers come last: `headers` cannot set one of these
    // (config refuses them by name), and a hand-built spec must not be able to
    // describe a protocol detail this client owns.
    const headers: Record<string, string> = {
      ...this.#headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (method !== 'initialize') {
      if (this.#protocolVersion !== undefined) {
        headers[MCP_PROTOCOL_VERSION_HEADER] = this.#protocolVersion
      }
      if (this.#sessionId !== undefined) headers[MCP_SESSION_ID_HEADER] = this.#sessionId
    }
    return headers
  }

  /** Non-2xx: keep what the server said, then name the case. */
  async #statusError(response: Response, method: string): Promise<McpError> {
    const status = response.status
    const said = sanitizeText((await this.#readText(response, HTTP_DIAGNOSTIC_CHARS)).trim(), 300)
    const line = `HTTP ${String(status)} to ${sanitizeText(method, 64)}${said === '' ? '' : `: ${said}`}`
    this.stderr.write(Buffer.from(`${line}\n`, 'utf8'))
    const subject = `mcp: server "${this.server}" answered HTTP ${String(status)} to ${method}`
    if (status === 401 || status === 403) {
      return new McpError(
        'E_HTTP_AUTH',
        `${subject}; put the token in "headers" (use \${env:NAME} so it is not stored in the file)`,
        { server: this.server },
      )
    }
    if (status === 404 && this.#sessionId !== undefined) {
      const lost = this.#sessionId
      this.#sessionId = undefined
      return new McpError(
        'E_SESSION_EXPIRED',
        `mcp: server "${this.server}" no longer knows session ${sanitizeText(lost, 64)}; ` +
          `the next call starts a new handshake`,
        { server: this.server },
      )
    }
    if (status >= 300 && status <= 399) {
      return new McpError(
        'E_HTTP_STATUS',
        `${subject}; a Streamable HTTP endpoint must answer the request itself, not redirect it`,
        { server: this.server },
      )
    }
    return new McpError('E_HTTP_STATUS', `${subject}${said === '' ? '' : `; it said: ${said}`}`, {
      server: this.server,
    })
  }

  /** Dispatch what a 2xx body carries, by content type (§B.6). */
  async #readBody(response: Response, method: string, id: number | undefined): Promise<void> {
    if (id === undefined) {
      // A notification: any 2xx is the acknowledgement, and a body is a courtesy.
      await cancelBody(response)
      return
    }
    const raw = response.headers.get('content-type') ?? ''
    const type = raw.toLowerCase()
    if (response.status === 202 || response.status === 204) {
      throw new McpError(
        'E_PROTOCOL',
        `mcp: server "${this.server}" answered ${method} with HTTP ${String(response.status)} and no ` +
          `body; a request needs a result`,
        { server: this.server },
      )
    }
    if (type.includes('text/event-stream')) {
      await this.#readEventStream(response, method, id)
      return
    }
    if (type === '' || type.includes('application/json')) {
      await this.#readJson(response, method, id)
      return
    }
    await cancelBody(response)
    throw new McpError(
      'E_HTTP_CONTENT_TYPE',
      `mcp: server "${this.server}" answered ${method} with content-type ` +
        `"${sanitizeText(raw, 120)}"; expected application/json or text/event-stream`,
      { server: this.server },
    )
  }

  async #readJson(response: Response, method: string, id: number): Promise<void> {
    const text = await this.#readText(response, MAX_FRAME_BYTES)
    if (text.length > MAX_FRAME_BYTES) {
      throw new McpError(
        'E_FRAME_TOO_LARGE',
        `mcp: server "${this.server}" answered ${method} with a body over the ` +
          `${String(MAX_FRAME_BYTES)}-byte frame limit; dropped it`,
        { server: this.server },
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      throw new McpError(
        'E_PROTOCOL',
        `mcp: server "${this.server}" answered ${method} with an application/json body that is ` +
          `not JSON`,
        { server: this.server },
      )
    }
    // A batch answers several ids at once; only ours belongs to this session, and
    // a bundled notification (a `list_changed`, a log message) is still a
    // notification the server meant to deliver.
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    let answered = false
    for (const message of messages) {
      if (!isRecord(message)) continue
      if (typeof message['method'] === 'string') {
        this.#handlers.message(message)
        continue
      }
      if (message['id'] !== id) {
        // A server cannot answer a request we did not make.
        this.#log(
          'debug',
          `mcp.${this.server}: dropped a reply to id ${describeId(message['id'])} for ${method}`,
        )
        continue
      }
      this.#handlers.message(message)
      answered = true
    }
    if (!answered) {
      throw new McpError(
        'E_PROTOCOL',
        `mcp: server "${this.server}" answered ${method} with a JSON body that carries no reply to ` +
          `id ${String(id)}`,
        { server: this.server },
      )
    }
  }

  async #readEventStream(response: Response, method: string, id: number): Promise<void> {
    const body = response.body
    if (body === null) {
      throw new McpError(
        'E_PROTOCOL',
        `mcp: server "${this.server}" answered ${method} with text/event-stream and no body`,
        { server: this.server },
      )
    }
    const reader = body.getReader()
    const decoder = new StringDecoder('utf8')
    const framer = new SseFramer()
    let answered = false
    try {
      while (!answered) {
        const { value, done } = await reader.read()
        if (done) break
        for (const frame of framer.write(decoder.write(Buffer.from(value)))) {
          const message = parseJson(frame)
          if (message === undefined) {
            this.#log('debug', `mcp.${this.server}: skipped a stream frame that is not JSON`)
            continue
          }
          if (!isRecord(message)) continue
          if (typeof message['method'] === 'string') {
            this.#handlers.message(message)
            continue
          }
          if (message['id'] !== id) {
            this.#log(
              'debug',
              `mcp.${this.server}: dropped a stream reply to id ${describeId(message['id'])}`,
            )
            continue
          }
          this.#handlers.message(message)
          answered = true
          break
        }
        if (framer.pending.length > MAX_FRAME_BYTES) {
          throw new McpError(
            'E_FRAME_TOO_LARGE',
            `mcp: server "${this.server}" streamed over the ${String(MAX_FRAME_BYTES)}-byte frame ` +
              `limit before answering ${method}; dropped it`,
            { server: this.server },
          )
        }
      }
    } finally {
      // §B.6: take the answer, then abort the body. Nothing here reconnects.
      await reader.cancel().catch(() => {})
    }
    if (!answered) {
      throw new McpError(
        'E_PROTOCOL',
        `mcp: server "${this.server}" closed the event stream without answering ${method} ` +
          `(id ${String(id)})`,
        { server: this.server },
      )
    }
  }

  /** Read a body as UTF-8 text, stopping just past `limit` characters. */
  async #readText(response: Response, limit: number): Promise<string> {
    const body = response.body
    if (body === null) return ''
    const reader = body.getReader()
    const decoder = new StringDecoder('utf8')
    let text = ''
    try {
      while (text.length <= limit) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.write(Buffer.from(value))
      }
      text += decoder.end()
    } finally {
      await reader.cancel().catch(() => {})
    }
    return text
  }
}

/**
 * The slice of the SSE grammar this transport needs.
 *
 * `data:` lines are the payload, several of them join with a newline, `event:`,
 * `id:` and `retry:` carry nothing this client acts on, a line starting with
 * `:` is a comment (the keep-alive most servers send while they think), and a
 * blank line ends the frame. Chunk boundaries are irrelevant: a frame split
 * mid-line, mid-`data:` or mid-`\r\n` is assembled here.
 */
export class SseFramer {
  #pending = ''
  #data: string[] = []

  /** The text of a frame that has not been completed yet. */
  get pending(): string {
    return this.#pending
  }

  write(chunk: string): string[] {
    this.#pending += chunk
    const frames: string[] = []
    for (;;) {
      const newline = this.#pending.indexOf('\n')
      if (newline < 0) return frames
      let line = this.#pending.slice(0, newline)
      this.#pending = this.#pending.slice(newline + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line === '') {
        if (this.#data.length > 0) frames.push(this.#data.join('\n'))
        this.#data = []
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      if (field !== 'data') continue
      let value = colon < 0 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      this.#data.push(value)
    }
  }
}

// --- helpers ---------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** A timeout we asked for, as opposed to a broken connection. */
function isAbort(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError' || error.name === 'TimeoutError'
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {})
}

/** `code` or `message`, whichever `fetch` gave us. */
function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = (error as { cause?: unknown }).cause
  const detail = cause instanceof Error ? cause.message : error.message
  return sanitizeText(detail === '' ? error.name : detail, 200)
}

/** `7`, or `"x"`, for a debug line about an id that is not ours. */
function describeId(value: unknown): string {
  return typeof value === 'number' ? String(value) : JSON.stringify(value)?.slice(0, 32) ?? 'none'
}
