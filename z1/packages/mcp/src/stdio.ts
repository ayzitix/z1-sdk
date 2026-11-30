/**
 * The stdio transport: one child per server, its own process group, and the
 * three things a long-lived child needs that `runProcess` does not do.
 *
 * 1. **stdin stays open.** The protocol is request/response over the same pipes
 *    for the life of the session, and closing stdin is the documented way to ask
 *    a stdio server to exit — so shutdown closes the pipe *first*, and signals
 *    the group only if the server did not take the hint.
 * 2. **stderr is a bounded ring**, not a result. {@link StderrRing} keeps the
 *    tail in characters, counts what fell off the front, and answers the last
 *    few lines for an error message. A server that writes everything to stderr
 *    and nothing to stdout is failing, and §B.5's message says so with those
 *    lines; stderr is never a tool result.
 * 3. **the child joins the host's child registry.** `trackHostChild` is what
 *    makes `process.on('exit')` SIGKILL the group when `runtime.close()` never
 *    ran, with no second registry in this package.
 *
 * The spawn options are the same ones `runProcess` uses, for the same two
 * reasons: `detached` gives a group to signal (a wrapper script's own child goes
 * with it), `windowsHide` stops a console window flashing on the user's screen,
 * and `shell: false` means the config's `command` is one executable name, never
 * a shell line.
 *
 * @module @z1/mcp/stdio
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { statSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

import {
  WINDOWS_CHILD_ENV,
  baseProcessEnv,
  signalProcessGroup,
  trackHostChild,
  untrackHostChild,
} from '@z1/node-host'

import { interpolateEnv, type McpServerSpec } from './config.ts'
import { McpError } from './errors.ts'
import { encodeFrame, LineFramer, parseFrame } from './framing.ts'
import { debugStderrSink, silentMcpLog, type McpLog } from './log.ts'
import { sanitizeText } from './text.ts'

/** Retained stderr per server, in characters. The tail is kept, never the process. */
export const STDERR_RETAIN_CHARS = 65_536

/** How long a disposed child gets after SIGTERM before SIGKILL. */
export const STDIO_KILL_GRACE_MS = 1_000

/** How long a force-killed child gets to report its exit. */
const POST_KILL_SETTLE_MS = 500

/**
 * Names a Windows child cannot reliably start without, copied on top of
 * `baseProcessEnv()`.
 *
 * Kept as this package's name so item 3's call sites and tests are untouched;
 * `@z1/node-host` owns the list now (`WINDOWS_CHILD_ENV`), because a hook child
 * needs exactly the same names and two copies is how one of them goes stale.
 */
export const MCP_WINDOWS_ENV: readonly string[] = WINDOWS_CHILD_ENV

/**
 * The environment one server gets.
 *
 * `baseProcessEnv()` by name (PATH, HOME, LANG, temp dirs, `LC_*`, `*_PROXY`),
 * then the Windows names above, then `envAllow` names, then `env` values with
 * `${env:NAME}` resolved. `process.env` is otherwise not passed: a server must
 * not inherit `RIVER_API_KEY`, `Z1_GITHUB_TOKEN`, or any `Z1_*`.
 */
export function buildServerEnv(
  spec: McpServerSpec,
  hostEnv: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const overrides: Record<string, string> = {}
  const caseInsensitive = platform === 'win32'
  if (caseInsensitive) {
    for (const name of MCP_WINDOWS_ENV) {
      const value = lookupEnv(hostEnv, name, true)
      if (value !== undefined) overrides[name] = value
    }
  }
  for (const name of spec.envAllow) {
    const value = lookupEnv(hostEnv, name, caseInsensitive)
    if (value !== undefined) overrides[name] = value
  }
  for (const [name, value] of Object.entries(spec.env)) {
    overrides[name] = interpolateEnv(value, hostEnv, { server: spec.name, field: `env.${name}` })
  }
  return baseProcessEnv(overrides)
}

/**
 * One host variable by name.
 *
 * Windows spells the same variable `SystemRoot`, `SYSTEMROOT` or `Path`
 * depending on who started the process, and `process.env` is case-insensitive
 * there while a plain object copied out of it is not. An exact match always wins,
 * so a POSIX host is unaffected.
 */
function lookupEnv(
  hostEnv: Record<string, string | undefined>,
  name: string,
  caseInsensitive: boolean,
): string | undefined {
  const exact = hostEnv[name]
  if (exact !== undefined || !caseInsensitive) return exact
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value !== undefined && key.toLowerCase() === wanted) return value
  }
  return undefined
}

/**
 * A character-bounded ring of a server's own output.
 *
 * Same rules as `background.ts`: the tail is kept, `dropped` counts the
 * characters that fell off the front, decoding goes through a `StringDecoder` so
 * a split character is not mangled, a lone low surrogate at the cut point is
 * trimmed rather than shown as half a character, and a chunk that is not UTF-8
 * text becomes `<binary N bytes>` instead of replacement-character soup.
 *
 * `text` is the bytes as they arrived, for a caller that needs them. `tail()` —
 * the only thing that reaches a message a model or a person reads — gives up
 * every character a terminal would act on instead of print, `\n` included: see
 * `text.ts` for why a quoted excerpt must not be able to start a line.
 */
export class StderrRing {
  readonly limit: number
  #text = ''
  #dropped = 0
  #decoder = new StringDecoder('utf8')

  constructor(limit: number = STDERR_RETAIN_CHARS) {
    this.limit = Math.max(1, Math.trunc(limit))
  }

  /** What is retained, newest last. */
  get text(): string {
    return this.#text
  }

  /** How many characters fell off the front. */
  get dropped(): number {
    return this.#dropped
  }

  /** True when nothing at all was written. */
  get empty(): boolean {
    return this.#text.length === 0 && this.#dropped === 0
  }

  write(chunk: Buffer): void {
    if (chunk.length === 0) return
    // A NUL byte means this is not text. Rendering it would put a wall of
    // replacement characters into a message a person has to read.
    if (chunk.includes(0)) {
      const pending = this.#decoder.end()
      if (pending.length > 0) this.#append(pending)
      this.#append(`<binary ${String(chunk.length)} bytes>`)
      return
    }
    const text = this.#decoder.write(chunk)
    if (text.length > 0) this.#append(text)
  }

  /** Flush a torn multi-byte sequence when the child is gone. */
  end(): void {
    const rest = this.#decoder.end()
    if (rest.length > 0) this.#append(rest)
  }

  /**
   * The last few lines, for an error message.
   *
   * At most `maxLines` non-empty lines and `maxChars` characters in total, taken
   * from the end: the last lines are the ones that name the cause, and a
   * transcript must not carry a stack trace. The result is **one line** — every
   * character a terminal acts on is escaped by {@link sanitizeText}, the newline
   * between two quoted lines included, so nothing in a server's stderr can
   * begin a line of its own in a log or a console row.
   */
  tail(maxLines = 3, maxChars = 400): string {
    const lines = this.#text
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0)
      .slice(-Math.max(1, maxLines))
    // Escaped before it is measured, so the cap counts what a reader sees, and
    // cut at a character boundary so half an escape sequence never survives.
    const units: string[] = []
    for (const [index, line] of lines.entries()) {
      if (index > 0) units.push(sanitizeText('\n'))
      for (const character of line) units.push(sanitizeText(character))
    }
    let joined = ''
    for (let index = units.length - 1; index >= 0; index -= 1) {
      const unit = units[index] ?? ''
      if (joined.length + unit.length > maxChars) break
      joined = unit + joined
    }
    return joined.trimStart()
  }

  #append(text: string): void {
    this.#text += text
    const overflow = this.#text.length - this.limit
    if (overflow <= 0) return
    // Never cut a surrogate pair in half: a lone low surrogate is unprintable
    // and costs the caller a character it cannot use.
    let cut = overflow
    const code = this.#text.charCodeAt(cut)
    if (code >= 0xdc00 && code <= 0xdfff) cut += 1
    this.#text = this.#text.slice(cut)
    this.#dropped += cut
  }
}

/** How a child ended, and whether it was us. */
export interface TransportExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  /** `dispose` when the host killed it, `frame` when a line was too large. */
  readonly reason?: 'dispose' | 'frame'
}

export interface StdioTransportHandlers {
  /** One parsed JSON-RPC message. */
  message(message: unknown): void
  /** One stdout line exceeded the frame cap; the transport is already dead. */
  overflow(bytes: number): void
  /** The child is gone. Called once. */
  exit(exit: TransportExit): void
  /** A stdout line that was not JSON at all; logged and skipped by the caller. */
  unparsed?(line: string): void
}

export interface StdioTransportOptions {
  server: string
  spec: McpServerSpec
  handlers: StdioTransportHandlers
  log?: McpLog
  /** Host environment `${env:NAME}` and `envAllow` read from. */
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
}

/**
 * Spawn a server and keep the connection.
 *
 * Resolves once the child exists (`spawn`), rejects with `E_SPAWN` when it does
 * not — a bad `cwd`, a `${env:…}` that is not set, or an executable the `PATH`
 * does not have. A failure to *start* is a start error with a fix in it, never a
 * ten-second wait that ends in a timeout.
 */
export async function createStdioTransport(
  options: StdioTransportOptions,
): Promise<StdioTransport> {
  const { spec, server } = options
  const command = spec.command ?? ''
  if (command === '') {
    throw new McpError('E_SPAWN', `mcp: server "${server}" has no command`, { server })
  }

  let cwdOk = true
  try {
    cwdOk = statSync(spec.cwd).isDirectory()
  } catch {
    cwdOk = false
  }
  if (!cwdOk) {
    throw new McpError(
      'E_SPAWN',
      `mcp: server "${server}" cannot start in "${spec.cwd}": the directory does not exist`,
      { server },
    )
  }

  const env = buildServerEnv(spec, options.env ?? process.env, options.platform ?? process.platform)

  const child = spawn(command, [...spec.args], {
    cwd: spec.cwd,
    env,
    shell: false,
    // Own process group: one group signal ends the server and whatever it
    // started, and the exit reaper reaches it without a second registry.
    detached: true,
    // `detached` alone allocates a console window on Windows.
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const transport = new StdioTransport({ ...options, child })
  await transport.ready()
  return transport
}

/** The live connection to one child. Created by {@link createStdioTransport}. */
export class StdioTransport {
  readonly server: string
  /** What the session branches on: a deadline here is a child to kill. */
  readonly kind = 'stdio' as const
  readonly #spec: McpServerSpec
  readonly #child: ChildProcess
  readonly #log: McpLog
  readonly #handlers: StdioTransportHandlers
  readonly stderr = new StderrRing()
  readonly #framer: LineFramer
  #stdoutDecoder = new StringDecoder('utf8')
  #closed = false
  #exited = false
  #killedByUs = false
  #disposed = false
  #readySettled = false
  #resolveReady: () => void = () => {}
  #rejectReady: (error: Error) => void = () => {}
  readonly #readyPromise: Promise<void>
  #resolveExit: () => void = () => {}
  readonly #exitPromise: Promise<void>
  #exitInfo: TransportExit | undefined

  constructor(options: StdioTransportOptions & { child: ChildProcess }) {
    this.server = options.server
    this.#spec = options.spec
    this.#child = options.child
    this.#log = options.log ?? silentMcpLog
    this.#handlers = options.handlers

    this.#exitPromise = new Promise<void>((resolve) => {
      this.#resolveExit = resolve
    })
    this.#readyPromise = new Promise<void>((resolve, reject) => {
      this.#resolveReady = resolve
      this.#rejectReady = reject
    })
    // `ready()` is always awaited by the factory, but the rejection is handled
    // here too so a child that dies before its first `spawn` cannot surface as
    // an unhandled rejection in the host's process.
    void this.#readyPromise.catch(() => {})

    const debugLine = debugStderrSink(options.server, this.#log, options.env ?? process.env)
    this.#framer = new LineFramer({
      line: (line) => {
        const message = parseFrame(line)
        if (message === undefined) {
          // Banners, `npm notice`, a stack trace on stdout: skipped, not fatal.
          this.#log('debug', `mcp.${this.server}: skipped a non-JSON stdout line`)
          this.#handlers.unparsed?.(line)
          return
        }
        this.#handlers.message(message)
      },
      overflow: (bytes) => {
        this.#killedByUs = true
        this.#closed = true
        this.#handlers.overflow(bytes)
        signalProcessGroup(this.#child, 'SIGKILL')
      },
    })

    // The child is adopted the moment it has a pid, before any byte moves:
    // a host that crashes must not leave it running.
    trackHostChild(this.#child)

    this.#child.on('spawn', () => {
      if (this.#readySettled) return
      this.#readySettled = true
      this.#resolveReady()
    })
    this.#child.on('error', (error) => {
      const detail = describeSpawnError(error, commandOf(this.#spec), this.#spec.cwd)
      if (!this.#readySettled) {
        this.#readySettled = true
        this.#rejectReady(
          new McpError('E_SPAWN', `mcp: server "${this.server}" could not start: ${detail}`, {
            server: this.server,
            cause: error,
          }),
        )
      }
      this.#log('error', `mcp.${this.server}: ${detail}`)
      this.#finish(null, null)
    })

    this.#child.stdout?.on('data', (chunk: Buffer) => {
      this.#framer.write(this.#stdoutDecoder.write(chunk))
    })
    this.#child.stderr?.on('data', (chunk: Buffer) => {
      const before = this.stderr.text.length
      this.stderr.write(chunk)
      if (debugLine !== undefined && this.stderr.text.length !== before) {
        // Only the new part, so a 64 KiB tail is not mirrored 64 KiB at a time.
        const appended = this.stderr.text.slice(Math.max(0, before))
        for (const line of appended.split('\n')) debugLine(line)
      }
    })
    // A server that closes its stdin reads nothing more; EPIPE is expected.
    this.#child.stdin?.on('error', () => {})

    this.#child.on('exit', (code, signal) => {
      this.#finish(code, signal)
    })
  }

  /** Resolves once the child exists; rejects with `E_SPAWN` when it cannot. */
  async ready(): Promise<void> {
    await this.#readyPromise
  }

  /** The exit record, for a caller that arrived after the event. */
  get exit(): TransportExit | undefined {
    return this.#exitInfo
  }

  get pid(): number | undefined {
    return this.#child.pid
  }

  /** The child's exit code, `null` while it is still running. */
  get exitCode(): number | null {
    return this.#child.exitCode
  }

  get closed(): boolean {
    return this.#closed || this.#exited
  }

  /** Send one JSON-RPC message. False when the pipe is gone. */
  send(message: unknown): boolean {
    if (this.closed) return false
    const stdin = this.#child.stdin
    if (stdin === null || stdin.destroyed) return false
    try {
      stdin.write(encodeFrame(message))
      return true
    } catch {
      return false
    }
  }

  /** Resolve once the child is gone (immediately if it already is). */
  async exited(): Promise<void> {
    await this.#exitPromise
  }

  /**
   * Stop the child: close stdin, then SIGTERM the group, then SIGKILL.
   *
   * Idempotent, and it never throws: a shutdown path that fails is a session
   * that cannot close.
   */
  async dispose(graceMs: number = STDIO_KILL_GRACE_MS): Promise<void> {
    if (this.#disposed) {
      await this.#exitPromise
      return
    }
    this.#disposed = true
    this.#killedByUs = true
    this.#closed = true

    // Closing the pipe is the documented ask; a server that honours it exits
    // with code 0 and never sees a signal.
    try {
      this.#child.stdin?.end()
    } catch {
      // The child may already have exited.
    }
    if (await this.#raceExit(graceMs)) return

    signalProcessGroup(this.#child, 'SIGTERM')
    if (await this.#raceExit(graceMs)) return

    signalProcessGroup(this.#child, 'SIGKILL')
    await this.#raceExit(Math.min(graceMs, POST_KILL_SETTLE_MS))
  }

  async #raceExit(ms: number): Promise<boolean> {
    if (this.#exited) return true
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(this.#exited)
      }, ms)
      timer.unref?.()
      void this.#exitPromise.then(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  #finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#exited) return
    this.#exited = true
    this.#closed = true
    this.stderr.end()
    // Whatever the child printed without a trailing newline is still a message.
    this.#framer.end()
    this.#stdoutDecoder.end()
    this.#exitInfo = {
      code,
      signal,
      ...(this.#killedByUs ? { reason: 'dispose' as const } : {}),
    }
    untrackHostChild(this.#child)
    this.#handlers.exit(this.#exitInfo)
    this.#resolveExit()
  }
}

function commandOf(spec: McpServerSpec): string {
  return spec.command ?? ''
}

/**
 * A spawn failure a person can act on.
 *
 * `ENOENT` is the common one and has two different causes — no such executable,
 * or a `cwd` that vanished — so the message names both the `PATH` it searched
 * and the space-in-the-command case `runProcess` already explains.
 */
function describeSpawnError(error: NodeJS.ErrnoException, command: string, cwd: string): string {
  const detail = error.message.length > 0 ? error.message : String(error)
  if (error.code !== 'ENOENT') return detail
  const spaced = /\s/.test(command)
    ? ` "${command}" contains a space, but a command is one executable name, not a shell line — put the arguments in "args".`
    : ''
  return (
    `ENOENT — no executable named "${command}" was found on PATH in ${cwd}${spaced} ` +
    `Check the name, or use an absolute path.`
  )
}

