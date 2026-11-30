/**
 * The worker transport: one long-lived child, its own process group, a
 * newline framer and a bounded stderr ring.
 *
 * It is `@z1/mcp`'s stdio transport reduced to what a checker needs, and the
 * framer is **copied rather than imported** on purpose: `@z1/mcp` exports only
 * its index, and a package that imports another package's internals is the
 * reason a refactor over there breaks a feature over here (§D.1).
 *
 * Three things a child like this needs that `runProcess` does not do:
 *
 * 1. **stdin stays open.** The protocol is request/response over the same pipes
 *    for the life of the session, so closing stdin is the documented way to ask
 *    the child to leave — shutdown closes the pipe *first* and signals the group
 *    only if the child did not take the hint.
 * 2. **stderr is a bounded ring**, not a result. A compiler that fails to load
 *    prints its stack there, and the last few lines are exactly what the one
 *    warning in §D.5 quotes. stderr is never a tool result and never grows.
 * 3. **the child joins the host's child registry.** `trackHostChild` is what
 *    makes `process.on('exit')` SIGKILL the group when `runtime.close()` never
 *    ran, with no second registry in this package (`node-host/src/process-run.ts`).
 *
 * `detached` gives the group something to signal (a wrapper's own child goes with
 * it) and `windowsHide` stops a console window flashing on the user's screen.
 *
 * @module @z1/lsp/stdio
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StringDecoder } from 'node:string_decoder'

import {
	WINDOWS_CHILD_ENV,
	baseProcessEnv,
	signalProcessGroup,
	trackHostChild,
	untrackHostChild,
} from '@z1/node-host'

import type { WorkerExit } from './types.js'

/** The most one protocol line may be before the connection is killed. */
export const MAX_WORKER_LINE_BYTES = 1024 * 1024

/** Retained stderr, in characters: the tail, never the process. */
export const WORKER_STDERR_CHARS = 8 * 1024

/** How long a polite shutdown waits for the child to leave on its own. */
export const WORKER_POLITE_MS = 200

/** How long SIGTERM gets before SIGKILL. */
export const WORKER_TERM_MS = 1_000

/** How long a force-killed child gets to report its exit. */
const WORKER_SETTLE_MS = 500

/** What the transport reports as it receives it. */
export interface WorkerTransportHandlers {
	/** One parsed protocol line. Non-object values arrive here too. */
	readonly message: (value: unknown) => void
	readonly exit: (record: WorkerExit) => void
	/** A line over {@link MAX_WORKER_LINE_BYTES}: the connection is dead. */
	readonly overflow: (bytes: number) => void
}

/** How to start one checker. */
export interface WorkerSpawnOptions {
	/** The child's working directory: the workspace the check belongs to. */
	readonly workspace: string
	/** Absolute path to `worker.js` (or `worker.ts` when running from `src/`). */
	readonly workerPath: string
	/** A `typescript` package directory, its `lib/typescript.js`, or a start dir. */
	readonly typescript?: string
}

/** One event the child produced, held until someone is listening. */
type WorkerEvent =
	| { readonly kind: 'message'; readonly value: unknown }
	| { readonly kind: 'exit'; readonly record: WorkerExit }
	| { readonly kind: 'overflow'; readonly bytes: number }

/** The live child, as the engine sees it. */
export interface WorkerTransport {
	readonly pid: number | undefined
	readonly exited: boolean
	/**
	 * Install the handlers, and replay whatever the child said first.
	 *
	 * A child can print `{ready:true}` and die before the caller has built its
	 * client, so events are buffered from the moment the process exists. One
	 * subscriber is enough: the client owns the wire, and the engine learns about
	 * an exit from the client's rejection.
	 */
	handlers(handlers: WorkerTransportHandlers): void
	/** Send one protocol line. False when the pipe is gone. */
	send(message: unknown): boolean
	/** The retained stderr tail, newest last. */
	stderrTail(): string
	/** Resolve once the child is gone (immediately if it already is). */
	whenExited(): Promise<WorkerExit>
	/** Close stdin, then SIGTERM, then SIGKILL. Idempotent, never throws. */
	close(options?: { readonly politeMs?: number; readonly termMs?: number }): Promise<void>
	/** SIGTERM, one second, SIGKILL — for a child that already broke the deadline. */
	kill(): Promise<void>
}

/** One complete, non-blank line; `overflow` means the byte cap was crossed. */
interface FrameSink {
	line(text: string): void
	overflow(bytes: number): void
}

/**
 * Split one stdout stream into lines, with a hard byte cap per line.
 *
 * A partial line is buffered until its newline, a non-JSON line is the client's
 * problem rather than a framing error, and a line over the cap kills the
 * connection while keeping only its byte count (§D.1).
 */
class LineFramer {
	readonly #sink: FrameSink
	#pending = ''
	#pendingBytes = 0
	#overflowed = false
	#overflowBytes = 0
	#dead = false

	constructor(sink: FrameSink) {
		this.#sink = sink
	}

	get dead(): boolean {
		return this.#dead
	}

	write(chunk: string): void {
		if (this.#dead) return
		let start = 0
		for (;;) {
			const newline = chunk.indexOf('\n', start)
			if (newline < 0) {
				this.#take(chunk.slice(start))
				return
			}
			this.#take(chunk.slice(start, newline))
			this.#finishLine()
			if (this.#dead) return
			start = newline + 1
		}
	}

	/** Flush a last line a child wrote without a trailing newline. */
	end(): void {
		if (this.#dead) return
		if (this.#overflowed || this.#pending.length > 0) this.#finishLine()
	}

	#take(piece: string): void {
		if (piece.length === 0) return
		const bytes = Buffer.byteLength(piece, 'utf8')
		if (this.#overflowed) {
			this.#overflowBytes += bytes
			return
		}
		this.#pending += piece
		this.#pendingBytes += bytes
		if (this.#pendingBytes <= MAX_WORKER_LINE_BYTES) return
		this.#overflowed = true
		this.#overflowBytes = this.#pendingBytes
		this.#pending = ''
		this.#pendingBytes = 0
	}

	#finishLine(): void {
		if (this.#overflowed) {
			const bytes = this.#overflowBytes
			this.#reset()
			this.#dead = true
			this.#sink.overflow(bytes)
			return
		}
		let line = this.#pending
		this.#reset()
		if (line.endsWith('\r')) line = line.slice(0, -1)
		if (line.trim() === '') return
		this.#sink.line(line)
	}

	#reset(): void {
		this.#pending = ''
		this.#pendingBytes = 0
		this.#overflowed = false
		this.#overflowBytes = 0
	}
}

/**
 * A character-bounded ring of a child's stderr.
 *
 * The tail is kept and `dropped` counts what fell off the front, decoding goes
 * through a `StringDecoder` so a split character survives, and a chunk with a NUL
 * byte becomes `<binary N bytes>` instead of a wall of replacement characters: one
 * warning a person reads is the whole point (§D.5).
 */
class StderrRing {
	readonly #limit: number
	#text = ''
	#dropped = 0
	readonly #decoder = new StringDecoder('utf8')

	constructor(limit: number) {
		this.#limit = Math.max(1, Math.trunc(limit))
	}

	get text(): string {
		return this.#text
	}

	write(chunk: Buffer): void {
		if (chunk.length === 0) return
		if (chunk.includes(0)) {
			this.#append(this.#decoder.end())
			this.#append(`<binary ${String(chunk.length)} bytes>`)
			return
		}
		this.#append(this.#decoder.write(chunk))
	}

	end(): void {
		this.#append(this.#decoder.end())
	}

	#append(text: string): void {
		if (text.length === 0) return
		this.#text += text
		if (this.#text.length <= this.#limit) return
		const cut = this.#text.length - this.#limit
		this.#dropped += cut
		this.#text = this.#text.slice(cut)
	}
}

/** The environment the child gets: an allowlist, plus the Windows names node needs. */
function workerEnv(hostEnv: Record<string, string | undefined>): Record<string, string> {
	const env = baseProcessEnv()
	if (process.platform !== 'win32') return env
	for (const name of WINDOWS_CHILD_ENV) {
		const value = hostEnv[name]
		if (value !== undefined) env[name] = value
	}
	return env
}

/**
 * Locate the child bootstrap next to a module, in the order the host's own
 * `resolveWorkerBootstrap` uses (`node-host/src/host.ts:390`).
 *
 * `worker.js` beside this file is the installed path; `../lib/worker.js` is the
 * one a test run from `src/` finds after a build; `./worker.ts` is the last
 * resort that lets the source run under Node's type stripping. A missing build
 * is a configuration error with a build hint, never a silent fallback: a checker
 * that quietly does nothing is worse than one that says why it is not there.
 */
export function resolveWorkerPath(moduleUrl: string | URL = import.meta.url): string {
	const candidates = [
		new URL('./worker.js', moduleUrl),
		new URL('../lib/worker.js', moduleUrl),
		new URL('./worker.ts', moduleUrl),
	]
	for (const candidate of candidates) {
		const path = fileURLToPath(candidate)
		if (existsSync(path)) return path
	}
	throw new Error(
		`@z1/lsp: the checker bootstrap was not found next to ${fileURLToPath(moduleUrl)}; ` +
			'build @z1/lsp first (pnpm -C z1 build)',
	)
}

/**
 * Start the child.
 *
 * A spawn failure is thrown synchronously by Node (an `ENOENT` on `execPath` is
 * the only realistic one, and `process.execPath` is already running this code);
 * everything that can fail later arrives through `handlers.exit`.
 */
export function spawnWorker(options: WorkerSpawnOptions): WorkerTransport {
	const args = [options.workerPath, `--workspace=${options.workspace}`]
	if (options.typescript !== undefined) args.push(`--typescript=${options.typescript}`)
	const child = spawn(process.execPath, args, {
		cwd: options.workspace,
		env: workerEnv(process.env),
		stdio: ['pipe', 'pipe', 'pipe'],
		windowsHide: true,
		detached: true,
	})
	trackHostChild(child)
	return new Transport(child)
}

class Transport implements WorkerTransport {
	readonly #child: ChildProcess
	readonly #framer: LineFramer
	readonly #stderr = new StderrRing(WORKER_STDERR_CHARS)
	readonly #stdout = new StringDecoder('utf8')
	#exitInfo: WorkerExit | undefined
	#closed = false
	#handlers: WorkerTransportHandlers | undefined
	#buffered: WorkerEvent[] = []
	#resolveExit: (record: WorkerExit) => void = () => undefined
	readonly #exitPromise: Promise<WorkerExit>

	constructor(child: ChildProcess) {
		this.#child = child
		this.#exitPromise = new Promise<WorkerExit>((resolve) => {
			this.#resolveExit = resolve
		})
		this.#framer = new LineFramer({
			line: (text) => {
				let value: unknown
				try {
					value = JSON.parse(text) as unknown
				} catch {
					// A banner or a stack trace on stdout is not a protocol line.
					return
				}
				this.#emit({ kind: 'message', value })
			},
			overflow: (bytes) => this.#emit({ kind: 'overflow', bytes }),
		})
		child.stdout?.on('data', (chunk: Buffer) => {
			this.#framer.write(this.#stdout.write(chunk))
		})
		child.stderr?.on('data', (chunk: Buffer) => {
			this.#stderr.write(chunk)
		})
		child.once('exit', (code, signal) => this.#finish(code, signal))
		child.once('error', () => this.#finish(child.exitCode, null))
	}

	handlers(handlers: WorkerTransportHandlers): void {
		this.#handlers = handlers
		const buffered = this.#buffered
		this.#buffered = []
		for (const event of buffered) this.#deliver(event)
	}

	/** Deliver now, or hold it until someone is listening. */
	#emit(event: WorkerEvent): void {
		if (this.#handlers === undefined) {
			this.#buffered.push(event)
			return
		}
		this.#deliver(event)
	}

	#deliver(event: WorkerEvent): void {
		const handlers = this.#handlers
		if (handlers === undefined) return
		if (event.kind === 'message') handlers.message(event.value)
		else if (event.kind === 'exit') handlers.exit(event.record)
		else handlers.overflow(event.bytes)
	}

	get pid(): number | undefined {
		return this.#child.pid
	}

	get exited(): boolean {
		return this.#exitInfo !== undefined
	}

	stderrTail(): string {
		return this.#stderr.text
	}

	send(message: unknown): boolean {
		if (this.#closed || this.exited) return false
		const stdin = this.#child.stdin
		if (stdin === null || stdin.destroyed) return false
		try {
			stdin.write(`${JSON.stringify(message)}\n`)
			return true
		} catch {
			return false
		}
	}

	async whenExited(): Promise<WorkerExit> {
		return await this.#exitPromise
	}

	async close(options: { politeMs?: number; termMs?: number } = {}): Promise<void> {
		const politeMs = options.politeMs ?? WORKER_POLITE_MS
		const termMs = options.termMs ?? WORKER_TERM_MS
		if (this.#closed && this.exited) return
		this.#closed = true
		try {
			this.#child.stdin?.end()
		} catch {
			// The child may already be gone.
		}
		if (await this.#raceExit(politeMs)) return
		signalProcessGroup(this.#child, 'SIGTERM')
		if (await this.#raceExit(termMs)) return
		signalProcessGroup(this.#child, 'SIGKILL')
		await this.#raceExit(Math.min(termMs, WORKER_SETTLE_MS))
	}

	async kill(): Promise<void> {
		if (this.exited) return
		this.#closed = true
		signalProcessGroup(this.#child, 'SIGTERM')
		if (await this.#raceExit(WORKER_TERM_MS)) return
		signalProcessGroup(this.#child, 'SIGKILL')
		await this.#raceExit(WORKER_SETTLE_MS)
	}

	async #raceExit(ms: number): Promise<boolean> {
		if (this.exited) return true
		return await new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => {
				resolve(this.exited)
			}, ms)
			timer.unref?.()
			void this.#exitPromise.then(() => {
				clearTimeout(timer)
				resolve(true)
			})
		})
	}

	#finish(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.#exitInfo !== undefined) return
		this.#closed = true
		this.#stderr.end()
		this.#framer.end()
		this.#stdout.end()
		const record: WorkerExit = { code, signal }
		this.#exitInfo = record
		untrackHostChild(this.#child)
		this.#emit({ kind: 'exit', record })
		this.#resolveExit(record)
	}
}
