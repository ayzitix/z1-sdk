/**
 * Test scaffolding: throwaway directories, a stub MCP server written at runtime,
 * and the small conveniences every spec needs.
 *
 * Nothing here is committed as a child program and nothing reaches the network:
 * `writeStub` emits one `.mjs` file into a temp directory, driven by a JSON spec
 * so a single stub can hang, crash, flood stderr, answer out of order or dump its
 * own environment.
 *
 * The real `@modelcontextprotocol/server-filesystem` fixture is used by
 * `fixture-server.spec.ts`, which skips cleanly when it is not on this machine.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { ApprovalDecision, ApprovalRequest, Json, ToolSchema } from '@z1/node'
import { createMockRuntimeServices } from '@z1/runtime'
import type { ApprovalService, ToolService } from '@z1/runtime'

import { loadMcpConfig, type McpConfig, type McpServersOptions, type McpSupervisor } from '../src/index.ts'
import { createMcpServers } from '../src/servers.ts'

/** Where the real fixture lives, overridable so the spec runs elsewhere too. */
export const FIXTURE_ROOT =
  process.env['Z1_MCP_FIXTURE_ROOT'] ?? 'C:/Users/oleksii/AppData/Local/Temp/z2q-fixtures/fs-root'

export const FIXTURE_SERVER =
  process.env['Z1_MCP_FIXTURE_SERVER'] ??
  'C:/Users/oleksii/AppData/Local/Temp/z2q-fixtures/mcp-server/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js'

/** True when the real filesystem server is on this machine. */
export const FIXTURE_PRESENT = existsSync(FIXTURE_SERVER) && existsSync(FIXTURE_ROOT)

/** Why the real-server spec was skipped, in one line. */
export const FIXTURE_SKIP_REASON = `the z2q fixture is not present at ${FIXTURE_SERVER} (or ${FIXTURE_ROOT}); set Z1_MCP_FIXTURE_SERVER and Z1_MCP_FIXTURE_ROOT to run this spec`

/** A fresh directory no other test and no real `mcp.json` can be confused with. */
export async function temporaryDirectory(label: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), `z1-mcp-${label}-`))
}

export async function removeDirectory(path: string): Promise<void> {
  // Windows keeps a directory handle for a moment after the last child that had
  // it as its `cwd` exits, so a single `rm` can fail with EBUSY.
  await rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

/** What the stub server does; every field is optional. */
export interface StubSpec {
  /** The `protocolVersion` to answer, or `null` to omit it. Default `2025-11-25`. */
  readonly version?: string | null
  /** Never answer `initialize`. */
  readonly initHang?: boolean
  /** Answer `initialize` with this JSON-RPC error. */
  readonly initError?: { readonly code: number; readonly message: string }
  readonly serverInfo?: { readonly name: string; readonly version: string }
  /** `tools/list` answers, one entry per page. */
  readonly tools?: readonly unknown[]
  readonly toolPages?: readonly (readonly unknown[])[]
  /** Never answer `tools/list`. */
  readonly listHang?: boolean
  /** Never answer `tools/call`. */
  readonly callHang?: boolean
  /** Answer `tools/call` this many milliseconds late. */
  readonly callDelayMs?: number
  /** `tools/call` answers with this whole result object. */
  readonly callResult?: unknown
  /** `tools/call` answers with these result objects, keyed by raw tool name. */
  readonly callResults?: Readonly<Record<string, unknown>>
  /** Write this line to stderr, then exit with `callExit` (default 3). */
  readonly callStderr?: string
  readonly callExit?: number
  /** Hold the first `tools/call` and answer the second one first. */
  readonly reverseCalls?: boolean
  /** Dump `process.env` as the `tools/call` text. */
  readonly envDump?: boolean
  /** A non-JSON line on stdout before the handshake answer. */
  readonly banner?: string
  /** Answer a request nobody made, on `initialize`. */
  readonly strayResponse?: boolean
  /** Send a `ping` request to the client, on `initialize`. */
  readonly pingFromServer?: boolean
  /** Send a `sampling/createMessage` request to the client, on `initialize`. */
  readonly samplingFromServer?: boolean
  /** Send `notifications/tools/list_changed` after the first `tools/list` answer. */
  readonly listChangedAfterList?: boolean
  /** Exit on the first `tools/call` only: the restarted child answers normally. */
  readonly dieOnce?: boolean
  /** Write this many characters to stderr before answering anything. */
  readonly stderrChars?: number
  /** Write a NUL-bearing chunk to stderr before answering anything. */
  readonly stderrNul?: boolean
  /** Write one stdout line of exactly this many bytes before answering anything. */
  readonly bigLine?: number
  /** Exit with this code on the first `tools/call`, after writing `callStderr`. */
  readonly callStderrExit?: boolean
}

/** The stub program, written once per suite into a temp directory. */
const STUB_SOURCE = String.raw`
import { appendFileSync, readFileSync } from 'node:fs'

const NL = String.fromCharCode(10)
const spec = JSON.parse(readFileSync(process.env.Z1_MCP_STUB_SPEC_FILE, 'utf8'))
const logFile = process.env.Z1_MCP_STUB_LOG

function readLog() {
  if (!logFile) return []
  try {
    return readFileSync(logFile, 'utf8')
      .split(NL)
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

function log(entry) {
  if (!logFile) return
  appendFileSync(logFile, JSON.stringify(entry) + NL)
}

log({ type: 'spawn', pid: process.pid })

if (spec.stderrChars) {
  const line = 'x'.repeat(99) + NL
  let written = 0
  while (written < spec.stderrChars) {
    process.stderr.write(line)
    written += 100
  }
  process.stderr.write('last stderr line' + NL)
}
if (spec.stderrNul) process.stderr.write(Buffer.from([0, 1, 2, 3, 0]))

if (spec.bigLine) process.stdout.write('y'.repeat(spec.bigLine) + NL)

const out = (message) => process.stdout.write(JSON.stringify(message) + NL)
const reply = (id, result) => out({ jsonrpc: '2.0', id, result })

let listCount = 0
let callCount = 0
const held = []

process.stdin.setEncoding('utf8')
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf(NL)) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (line.trim() === '') continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    handle(message)
  }
})
process.stdin.on('end', () => {
  log({ type: 'stdin-end' })
  process.exit(0)
})

function handle(message) {
  log({ type: 'recv', message })
  if (message.method === 'initialize') return onInitialize(message)
  if (message.method === 'notifications/initialized') {
    log({ type: 'initialized' })
    return
  }
  if (message.method === 'tools/list') return onList(message)
  if (message.method === 'tools/call') return onCall(message)
  if (message.method === 'notifications/cancelled') {
    log({ type: 'cancelled', requestId: message.params && message.params.requestId })
    return
  }
  if (Object.hasOwn(message, 'id')) log({ type: 'response', message })
}

function onInitialize(message) {
  if (spec.initHang) {
    log({ type: 'init-hang' })
    return
  }
  if (spec.banner) process.stdout.write(spec.banner + NL)
  if (spec.strayResponse) reply(9999, { stray: true })
  if (spec.pingFromServer) out({ jsonrpc: '2.0', id: 555, method: 'ping' })
  if (spec.samplingFromServer) {
    out({ jsonrpc: '2.0', id: 556, method: 'sampling/createMessage', params: {} })
  }
  if (spec.initError) {
    out({ jsonrpc: '2.0', id: message.id, error: spec.initError })
    return
  }
  const result = {
    capabilities: { tools: { listChanged: true } },
    serverInfo: spec.serverInfo || { name: 'stub-server', version: '1.0.0' },
  }
  if (spec.version !== null) result.protocolVersion = spec.version || '2025-11-25'
  reply(message.id, result)
}

function onList(message) {
  listCount += 1
  log({ type: 'list', count: listCount })
  if (spec.listHang) return
  const index = message.params && message.params.cursor ? Number(message.params.cursor) : 0
  if (spec.toolPages) {
    const result = { tools: spec.toolPages[index] || [] }
    if (index + 1 < spec.toolPages.length) result.nextCursor = String(index + 1)
    reply(message.id, result)
    return
  }
  reply(message.id, { tools: spec.tools || [] })
  if (spec.listChangedAfterList && listCount === 1) {
    setTimeout(() => out({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }), 20)
  }
}

function onCall(message) {
  callCount += 1
  const name = message.params && message.params.name
  if (spec.callHang) {
    log({ type: 'call-hang', id: message.id })
    return
  }
  if (spec.callStderr) process.stderr.write(spec.callStderr + NL)
  if (spec.callStderr && (spec.callExit !== undefined || spec.callStderrExit)) {
    // dieOnce makes the restarted child answer normally, which is what lets a
    // test show that one good call resets the failure counter.
    const alreadyDied = readLog().some((entry) => entry.type === 'call-died')
    if (!spec.dieOnce || !alreadyDied) {
      log({ type: 'call-died' })
      setTimeout(() => process.exit(spec.callExit === undefined ? 3 : spec.callExit), 5)
      return
    }
  }
  if (spec.reverseCalls) {
    if (callCount === 1) {
      held.push(() => reply(message.id, { content: [{ type: 'text', text: 'call:' + message.id }] }))
      return
    }
    reply(message.id, { content: [{ type: 'text', text: 'call:' + message.id }] })
    const next = held.shift()
    if (next) setTimeout(next, 10)
    return
  }
  const answer = () => {
    if (spec.envDump) {
      reply(message.id, { content: [{ type: 'text', text: JSON.stringify(process.env) }] })
      return
    }
    if (spec.callResults && Object.hasOwn(spec.callResults, name)) {
      reply(message.id, spec.callResults[name])
      return
    }
    reply(message.id, spec.callResult || { content: [{ type: 'text', text: 'ok ' + name }] })
  }
  if (spec.callDelayMs) setTimeout(answer, spec.callDelayMs)
  else answer()
}
`

export interface Stub {
  /** `node <script>`, ready to paste into a server entry's `command`/`args`. */
  readonly command: string
  readonly args: readonly string[]
  /** Every message the stub received, in order. */
  messages(): readonly Json[]
  /** Messages of one `type` the stub logged. */
  ofType(type: string): readonly Record<string, Json>[]
  /** How many times the stub process started. */
  spawns(): number
}

/** Write the stub server and its spec into `directory`. */
export function writeStub(directory: string, spec: StubSpec): Stub {
  mkdirSync(directory, { recursive: true })
  const script = join(directory, 'stub-server.mjs')
  const specFile = join(directory, 'stub-spec.json')
  const logFile = join(directory, 'stub-log.jsonl')
  writeFileSync(script, STUB_SOURCE, 'utf8')
  writeFileSync(specFile, JSON.stringify(spec), 'utf8')
  writeFileSync(logFile, '', 'utf8')

  const read = (): Record<string, Json>[] => {
    const text = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
    const entries: Record<string, Json>[] = []
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        entries.push(JSON.parse(line) as Record<string, Json>)
      } catch {
        // A half-written line while the child is still appending.
      }
    }
    return entries
  }

  return {
    command: process.execPath,
    args: [script],
    messages: () => read(),
    ofType: (type) => read().filter((entry) => entry['type'] === type),
    spawns: () => read().filter((entry) => entry['type'] === 'spawn').length,
  }
}

/** The `env` a stub needs to find its own spec and log. */
export function stubEnv(directory: string): Record<string, string> {
  return {
    Z1_MCP_STUB_SPEC_FILE: join(directory, 'stub-spec.json'),
    Z1_MCP_STUB_LOG: join(directory, 'stub-log.jsonl'),
  }
}

export interface ServerEntry {
  readonly type?: 'stdio' | 'http'
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Record<string, string>
  readonly envAllow?: readonly string[]
  readonly cwd?: string
  readonly disabled?: boolean
  readonly approval?: string
  readonly lifecycle?: string
  readonly timeouts?: Record<string, number>
  readonly url?: string
  readonly headers?: Record<string, string>
}

/** Write an `mcp.json` and load it, exactly as a host would. */
export function configFor(
  workspace: string,
  servers: Record<string, ServerEntry>,
  options: { defaults?: Record<string, unknown>; file?: string } = {},
): McpConfig {
  const file = options.file ?? join(workspace, 'mcp.json')
  mkdirSync(dirname(file), { recursive: true })
  const body = {
    schemaVersion: 1,
    ...(options.defaults === undefined ? {} : { defaults: options.defaults }),
    servers,
  }
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  return loadMcpConfig({ workspace, env: { Z1_MCP_FILE: file } })
}

export interface Harness {
  readonly config: McpConfig
  readonly supervisor: McpSupervisor
  readonly artifacts: ReturnType<typeof createMockRuntimeServices>['artifacts']
  /** The run's tool service: the supervisor's decorator over an empty inner. */
  readonly tools: ToolService
  /** Every approval the decorator asked for, in order. */
  readonly approvals: ApprovalRequest[]
  dispose(): Promise<void>
}

/** An approval service that records and answers what the test told it to. */
export function recordingApproval(
  decision: ApprovalDecision | ((request: ApprovalRequest) => ApprovalDecision) = 'allowed-once',
): ApprovalService & { readonly requests: ApprovalRequest[] } {
  const requests: ApprovalRequest[] = []
  return {
    requests,
    async request(request): Promise<ApprovalDecision> {
      requests.push(request)
      return typeof decision === 'function' ? decision(request) : decision
    },
  }
}

/** An inner service with no tools, so a spec only sees what MCP brought. */
export function emptyToolService(target: ToolSchema[] = []): ToolService {
  return {
    async list() {
      return target
    },
    async call(name) {
      throw new Error(`the inner service has no tool "${name}"`)
    },
  }
}

/**
 * A supervisor over one stub server.
 *
 * `idleMs: 0` disables the idle stop so a test never races it; the lifecycle
 * spec turns it on explicitly.
 */
export function harnessFor(
  config: McpConfig,
  options: Partial<McpServersOptions> & { log?: McpServersOptions['log'] } = {},
): Harness {
  const mock = createMockRuntimeServices()
  const env = { ...process.env, ...options.env } as Record<string, string | undefined>
  const supervisor = createMcpServers({
    config,
    artifacts: mock.artifacts,
    env,
    idleMs: 0,
    ...options,
  })
  const approvals: ApprovalRequest[] = []
  const approval: ApprovalService = {
    async request(request) {
      approvals.push(request)
      return 'allowed-once'
    },
  }
  const tools = supervisor.toolService({
    inner: emptyToolService(),
    approval,
    artifacts: mock.artifacts,
  })
  return {
    config,
    supervisor,
    artifacts: mock.artifacts,
    tools,
    approvals,
    dispose: async () => {
      await supervisor.dispose()
    },
  }
}

/** Poll until `ready()` returns true, or fail with the message. */
export async function waitFor(
  ready: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await ready()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** The message of anything thrown, for a `rejects` assertion. */
export function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** True when `pid` is still a live process. */
export function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'EPERM'
  }
}

/** Append one line to a file; used by a spec that needs its own log. */
export function appendLine(file: string, line: string): void {
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${line}\n`, 'utf8')
}
