/**
 * The engine: one checker child per runtime, started lazily, serialized per
 * project, bounded by a deadline, and stopped by its owner — never by a run.
 *
 * The lifecycle is the feature (§D.3). A chat session is many turns, so a cold
 * start (1.45 s) per turn would make the append cost more than the check it
 * saves; the child therefore lives at **runtime** scope, dies with
 * `runtime.close()`, and is dropped after ten idle minutes. What *is* run-scoped
 * is the baseline map, and that lives in `service.ts` with the decorator.
 *
 * Every failure a checker can have is one of five, and each has one answer:
 *
 * | what happened | what the engine does |
 * | --- | --- |
 * | no `typescript` above the file | answers `no-typescript` without spawning; one warning per session (§D.4) |
 * | the child exits on its own | the answer says `exit`; the next check restarts, up to `MAX_RESTARTS`, 500 ms apart |
 * | a check misses the deadline | kills the child and disables the engine for the session: a hang that already cost 6 s does not get three more tries |
 * | the fifth start of the session | refused: `exhausted`, disabled for the session |
 * | the workspace's own config is unreadable | `project-error`, with the compiler's message |
 *
 * `Z1_LSP=0` disables the whole engine before any of that: no child, no block,
 * and the tool answers `unavailable: diagnostics are off (Z1_LSP=0)`.
 *
 * @module @z1/lsp/engine
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import type { ToolService } from '@z1/runtime'

import {
	shownPath,
	warnExhausted,
	warnExited,
	warnNoTypescript,
	warnProject,
	warnTimeout,
} from './errors.js'
import { prepareDiagnostics } from './render.js'
import { createDiagnosticsToolService } from './service.js'
import { resolveWorkerPath, spawnWorker } from './stdio.js'
import type {
	CheckResult,
	DiagnosticsEngine,
	EngineStatus,
	LspLog,
	UnavailableDetail,
	WorkerExit,
	WorkerStatus,
} from './types.js'
import {
	WorkerExitError,
	WorkerFatalError,
	WorkerProtocolError,
	createWorkerClient,
	type WorkerCheckAnswer,
	type WorkerClient,
} from './worker-client.js'

/** `Z1_LSP=0` turns the engine off (§I.7). */
export const LSP_ENV = 'Z1_LSP'

/** The per-check deadline, clamped to 1–30 s. */
export const TIMEOUT_ENV = 'Z1_LSP_TIMEOUT_MS'

/** The idle stop; `0` disables it. */
export const IDLE_ENV = 'Z1_LSP_IDLE_MS'

/** `Z1_LSP_LOG=1` writes a bounded log under `.z1/lsp/` (§D.6). */
export const LOG_ENV = 'Z1_LSP_LOG'

/** Six seconds: a real project answers in a quarter of this (§0.2). */
export const DEFAULT_TIMEOUT_MS = 6_000

/** Below a second, a first check would time out on a cold compiler. */
export const MIN_TIMEOUT_MS = 1_000

/** Past thirty seconds the answer is stale anyway. */
export const MAX_TIMEOUT_MS = 30_000

/** Ten minutes of no checks drops the child and every cached project. */
export const DEFAULT_IDLE_MS = 600_000

/** How many restarts this engine will attempt after the first start. */
export const MAX_RESTARTS = 3

/** How long a restart waits after a death. */
export const RESTART_BACKOFF_MS = 500

/** How long the child gets to report the exit a fatal line promised. */
const EXIT_SETTLE_MS = 500

/** Project file names, in the order they win a directory. */
const PROJECT_FILES: readonly string[] = ['tsconfig.json', 'jsconfig.json']

/** The optional log's cap, in bytes (§D.6). */
export const LOG_MAX_BYTES = 64 * 1024

/** `Z1_LSP_LOG=1` (or `true`/`on`) turns the log on; anything else leaves it off. */
export function isLoggingOn(env: Record<string, string | undefined>): boolean {
	const value = env[LOG_ENV]?.trim().toLowerCase()
	return value === '1' || value === 'true' || value === 'on'
}

/** What `createLsp` needs. */
export interface LspOptions {
	/** The workspace the checks belong to; absolute, like the runtime's `cwd`. */
	readonly workspace: string
	/** The runtime's resolved environment; no `process.env` interpolation. */
	readonly env?: Record<string, string | undefined>
	/** `serviceLog` in `bootstrap`: `(level, message)` → `z1: [level] …`. */
	readonly log?: LspLog
	/**
	 * Where to resolve `typescript` from.
	 *
	 * A `typescript` package directory, its `lib/typescript.js`, or a directory
	 * whose `node_modules` holds it. The tests point this at the repository's own
	 * compiler so a temp workspace needs no symlink and no network (§G).
	 */
	readonly typescript?: string
	/** Override the child bootstrap. Tests use it to spawn a stub (§G 16, 17). */
	readonly workerPath?: string
	/** Override the deadline (`Z1_LSP_TIMEOUT_MS`). */
	readonly timeoutMs?: number
	/** Override the idle stop (`Z1_LSP_IDLE_MS`); `0` disables it. */
	readonly idleMs?: number
}

/** What the engine exposes to a host. */
export interface LspEngine extends DiagnosticsEngine {
	/** The decorator one run composes over its tool service (§B.1). */
	toolService(input: { readonly inner: ToolService }): ToolService
	status(): EngineStatus
	/** The child's pid while one is alive; `undefined` otherwise. */
	workerPid(): number | undefined
	/**
	 * The child's own counters: how many projects it holds, how many configs it
	 * parsed, how many checks it ran (§D.1).
	 *
	 * `undefined` when no child is live. Nothing the model sees depends on this;
	 * it exists so "one parse, not two" and "the same service" are assertable
	 * without a stopwatch, which is what test 19 of §G does.
	 */
	workerStatus(): Promise<WorkerStatus | undefined>
	dispose(): Promise<void>
}

/** `Z1_LSP` set to `0`, `false`, `off` or `no` (trimmed, any case) turns it off. */
export function lspEnabled(env: Record<string, string | undefined>): boolean {
	const value = env[LSP_ENV]?.trim().toLowerCase()
	if (value === undefined || value === '') return true
	return value !== '0' && value !== 'false' && value !== 'off' && value !== 'no'
}

/** A number from the environment, clamped; anything unparseable is the default. */
function clampMs(raw: string | undefined, fallback: number, minimum: number, maximum: number): number {
	if (raw === undefined || raw.trim() === '') return fallback
	const value = Number(raw)
	if (!Number.isFinite(value)) return fallback
	return Math.min(maximum, Math.max(minimum, Math.trunc(value)))
}

/** The check missed its deadline. Its own class, so a real exit is never mistaken for it. */
class DeadlineExceeded extends Error {
	readonly ms: number

	constructor(ms: number) {
		super(`the checker did not answer within ${String(ms)} ms`)
		this.name = 'DeadlineExceeded'
		this.ms = ms
	}
}

/** The engine refused to answer, and this is why. Internal: `check` turns it into a status. */
class Unavailable extends Error {
	readonly detail: UnavailableDetail

	constructor(detail: UnavailableDetail) {
		super(detail.reason)
		this.name = 'Unavailable'
		this.detail = detail
	}
}

/** One death, and the stage it belongs to (the warning says which). */
interface Death {
	readonly detail: UnavailableDetail
	readonly beforeReady: boolean
	readonly tail: string
}

/**
 * Build the engine for one runtime.
 *
 * Nothing is spawned here: `createRuntime` builds this and returns, so a
 * workspace that never edits a `.ts` file never has a checker process (§D.3).
 */
export function createEngine(options: LspOptions): LspEngine {
	const workspace = resolve(options.workspace)
	const env = options.env ?? process.env
	const log = options.log ?? ((): void => undefined)
	const typeScriptHint = options.typescript
	const workerPathOption = options.workerPath
	const timeoutMs = clampMs(
		env[TIMEOUT_ENV] ?? (options.timeoutMs === undefined ? undefined : String(options.timeoutMs)),
		DEFAULT_TIMEOUT_MS,
		MIN_TIMEOUT_MS,
		MAX_TIMEOUT_MS,
	)
	const idleMs =
		options.idleMs ?? clampMs(env[IDLE_ENV], DEFAULT_IDLE_MS, 0, Number.MAX_SAFE_INTEGER)
	const enabled = lspEnabled(env)
	// `Z1_LSP_LOG=1` writes the bounded record of §D.6: the child's stderr and one
	// line per check, in `.z1/lsp/checker.log`, truncated when the engine starts and
	// kept under 64 KiB. It exists so that "the checker says nothing and I do not
	// know why" is answerable without a debugger, and nothing the agent reads ever
	// comes from it.
	const logOn = isLoggingOn(env)
	let logFile: string | undefined

	let client: WorkerClient | undefined
	let starting: Promise<WorkerClient> | undefined
	/** Set once the engine can no longer answer: a timeout, or the restart budget. */
	let off: UnavailableDetail | undefined
	let disposed = false
	/** The engine asked for the exit, so it is not a crash worth a warning. */
	let closing = false
	let starts = 0
	let lastDeath: Death | undefined
	let idleTimer: NodeJS.Timeout | undefined
	let disposing: Promise<void> | undefined
	const warned = new Set<string>()
	const queues = new Map<string, Promise<unknown>>()
	const projectKeys = new Map<string, string>()
	const typeScriptSeen = new Map<string, boolean>()
	let hintChecked: boolean | undefined

	/** Append one line to the optional log, truncating it on first use (§D.6). */
	function record(line: string): void {
		if (!logOn) return
		try {
			if (logFile === undefined) {
				const directory = join(workspace, '.z1', 'lsp')
				mkdirSync(directory, { recursive: true })
				logFile = join(directory, 'checker.log')
				writeFileSync(logFile, `# z1 lsp ${new Date().toISOString()} ${workspace}\n`)
			}
			appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`)
			if (statSync(logFile).size > LOG_MAX_BYTES) {
				const kept = readFileSync(logFile, 'utf8').slice(-Math.floor(LOG_MAX_BYTES / 2))
				writeFileSync(logFile, kept.slice(kept.indexOf('\n') + 1))
			}
		} catch {
			// A log that cannot be written is not a checker that cannot answer.
		}
	}

	/** Emit a warning once per session per reason (§D.5). */
	function warnOnce(key: string, message: string): void {
		if (warned.has(key)) return
		warned.add(key)
		log('warn', message)
		record(`warn ${message}`)
	}

	/**
	 * Is there a compiler for this file?
	 *
	 * The same walk `worker.ts` does — `node_modules/typescript` from the file's
	 * directory upward — asked *here* so a workspace without one costs a few
	 * `stat`s and no process. That distinction is why a missing compiler is
	 * silence in the append path (§D.4 row 1) while a child that dies is a line.
	 */
	function typeScriptAvailable(file: string): boolean {
		if (typeScriptHint !== undefined) {
			hintChecked ??= hintLooksValid(typeScriptHint)
			return hintChecked
		}
		let directory = dirname(file)
		const walked: string[] = []
		for (;;) {
			if (typeScriptSeen.get(directory) === true) {
				for (const seen of walked) typeScriptSeen.set(seen, true)
				return true
			}
			walked.push(directory)
			if (holdsTypeScript(directory)) {
				for (const seen of walked) typeScriptSeen.set(seen, true)
				return true
			}
			const parent = dirname(directory)
			if (parent === directory) return false
			directory = parent
		}
	}

	/** The nearest `tsconfig.json`/`jsconfig.json`, or the workspace. */
	function projectKeyFor(file: string): string {
		let directory = dirname(file)
		const walked: string[] = []
		for (;;) {
			const known = projectKeys.get(directory)
			if (known !== undefined) {
				for (const seen of walked) projectKeys.set(seen, known)
				return known
			}
			walked.push(directory)
			for (const name of PROJECT_FILES) {
				const candidate = join(directory, name)
				if (existsSync(candidate)) {
					for (const seen of walked) projectKeys.set(seen, candidate)
					return candidate
				}
			}
			if (directory === workspace) return workspace
			const parent = dirname(directory)
			if (parent === directory) return workspace
			directory = parent
		}
	}

	/** One FIFO per project: a check waits for the one ahead of it (§B.3). */
	function enqueue<T>(key: string, run: () => Promise<T>): Promise<T> {
		const previous = queues.get(key) ?? Promise.resolve()
		const next = previous.then(run, run)
		queues.set(
			key,
			next.then(
				() => undefined,
				() => undefined,
			),
		)
		return next
	}

	function deathOf(error: unknown, exit: WorkerExit | undefined, tail: string): Death {
		if (error instanceof WorkerExitError) {
			return {
				detail: { reason: 'exit', code: error.exit.code, signal: error.exit.signal },
				beforeReady: false,
				tail,
			}
		}
		if (error instanceof WorkerFatalError) {
			return {
				detail: {
					reason: 'exit',
					code: exit?.code ?? null,
					signal: exit?.signal ?? null,
					message: error.message,
				},
				beforeReady: true,
				tail,
			}
		}
		const message = error instanceof Error ? error.message : String(error)
		return {
			detail: { reason: 'exit', code: exit?.code ?? null, signal: exit?.signal ?? null, message },
			beforeReady: false,
			tail,
		}
	}

	/** One warning, and the detail the next answer quotes. */
	function recordDeath(death: Death): void {
		lastDeath = death
		record(`death ${goneKey(death.detail)}${death.tail.length > 0 ? ` ${death.tail}` : ''}`)
		const head = death.detail.message
		const parts = [head, death.tail].filter((part): part is string => part !== undefined && part !== '')
		warnOnce(
			`death:${goneKey(death.detail)}`,
			warnExited(death.detail, parts.join(' — '), death.beforeReady),
		)
	}

	function goneKey(detail: UnavailableDetail): string {
		return detail.signal === undefined || detail.signal === null
			? `code:${String(detail.code ?? 0)}`
			: `signal:${detail.signal}`
	}

	function touchIdle(): void {
		if (idleTimer !== undefined) {
			clearTimeout(idleTimer)
			idleTimer = undefined
		}
		if (idleMs <= 0) return
		idleTimer = setTimeout(() => {
			idleTimer = undefined
			void stopIdle()
		}, idleMs)
		idleTimer.unref?.()
	}

	/** Idle stop: the next check starts a new child (§D.3). */
	async function stopIdle(): Promise<void> {
		const dying = client
		client = undefined
		if (dying === undefined) return
		closing = true
		try {
			await dying.close()
		} finally {
			closing = false
		}
	}

	function delay(ms: number): Promise<void> {
		return new Promise((done) => {
			const timer = setTimeout(done, ms)
			timer.unref?.()
		})
	}

	/** Wait briefly for the exit record of a child that just reported a fatal. */
	async function settleExit(dead: WorkerClient): Promise<WorkerExit | undefined> {
		const raced = await Promise.race([dead.exited(), delay(EXIT_SETTLE_MS)])
		return raced === undefined ? undefined : (raced as WorkerExit)
	}

	async function start(): Promise<WorkerClient> {
		if (starts >= 1 + MAX_RESTARTS) {
			const detail: UnavailableDetail = {
				reason: 'exhausted',
				starts,
				...(lastDeath === undefined ? {} : { code: lastDeath.detail.code, signal: lastDeath.detail.signal }),
			}
			off = detail
			warnOnce('exhausted', warnExhausted(starts))
			throw new Unavailable(detail)
		}
		if (starts > 0) await delay(RESTART_BACKOFF_MS)
		starts += 1
		let transport
		try {
			const workerPath = workerPathOption ?? resolveWorkerPath()
			transport = spawnWorker({
				workspace,
				workerPath,
				...(typeScriptHint === undefined ? {} : { typescript: typeScriptHint }),
			})
		} catch (error) {
			const detail: UnavailableDetail = {
				reason: 'exit',
				code: null,
				signal: null,
				message: error instanceof Error ? error.message : String(error),
			}
			recordDeath({ detail, beforeReady: true, tail: '' })
			throw new Unavailable(detail)
		}
		const spawned = transport
		let created: WorkerClient | undefined
		created = createWorkerClient(spawned, {
			onExit: () => {
				// A child that leaves between checks is noticed on the next one; the
				// one that leaves mid-request is noticed by the rejection.
				if (closing) return
				if (client === created) client = undefined
			},
		})
		const live = created
		try {
			await live.ready()
		} catch (error) {
			const exit = await settleExit(live)
			if (!spawned.exited) await live.kill()
			const death = deathOf(error, exit, spawned.stderrTail())
			recordDeath({ ...death, beforeReady: true })
			throw new Unavailable(death.detail)
		}
		return live
	}

	async function ensureClient(): Promise<WorkerClient> {
		if (disposed) throw new Unavailable({ reason: 'disabled' })
		if (off !== undefined) throw new Unavailable(off)
		if (client !== undefined && client.alive) return client
		if (starting !== undefined) return await starting
		starting = start()
		try {
			const started = await starting
			client = started
			return started
		} finally {
			starting = undefined
		}
	}

	/** Race one request against the deadline; the timer never outlives the answer. */
	async function withDeadline<T>(work: Promise<T>): Promise<T> {
		const expired = new DeadlineExceeded(timeoutMs)
		let timer: NodeJS.Timeout | undefined
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(expired)
			}, timeoutMs)
			timer.unref?.()
		})
		try {
			return await Promise.race([work, timeout])
		} finally {
			if (timer !== undefined) clearTimeout(timer)
		}
	}

	/** Stop the child after a hang and latch the session off (§D.3). */
	async function giveUp(current: WorkerClient, detail: UnavailableDetail): Promise<CheckResult> {
		await current.kill()
		if (client === current) client = undefined
		off = detail
		return { status: 'unavailable', detail, durationMs: 0 }
	}

	async function runCheck(file: string): Promise<CheckResult> {
		const started = Date.now()
		let current: WorkerClient
		try {
			current = await ensureClient()
		} catch (error) {
			if (error instanceof Unavailable) {
				return { status: 'unavailable', detail: error.detail, durationMs: Date.now() - started }
			}
			throw error
		}
		let answer: WorkerCheckAnswer
		try {
			answer = await withDeadline(current.check(file))
		} catch (error) {
			if (error instanceof DeadlineExceeded) {
				// A hang kills the child and disables the engine: a check that already
				// cost the deadline does not get three more attempts (§D.3).
				const detail: UnavailableDetail = { reason: 'timeout', ms: timeoutMs }
				warnOnce('timeout', warnTimeout(timeoutMs))
				const answer = await giveUp(current, detail)
				return { ...answer, durationMs: Date.now() - started }
			}
			if (error instanceof WorkerProtocolError && error.code === 'start-timeout') {
				const detail: UnavailableDetail = { reason: 'timeout', ms: error.message.includes('15') ? 15_000 : timeoutMs }
				warnOnce('start-timeout', warnTimeout(detail.ms ?? timeoutMs))
				const answer = await giveUp(current, detail)
				return { ...answer, durationMs: Date.now() - started }
			}
			if (error instanceof WorkerProtocolError) {
				// The child is alive and said why: a project it cannot read is one
				// sentence, not a dead checker (§D.4 row 6).
				const project = projectKeyFor(file)
				warnOnce(`project:${project}`, warnProject(project, error.message))
				return {
					status: 'unavailable',
					detail: { reason: 'project-error', project, message: error.message },
					durationMs: Date.now() - started,
				}
			}
			const exit = await settleExit(current)
			const death = deathOf(error, exit, current.stderrTail())
			recordDeath(death)
			if (client === current) client = undefined
			return { status: 'unavailable', detail: death.detail, durationMs: Date.now() - started }
		}
		touchIdle()
		const durationMs = Math.max(0, Date.now() - started)
		record(
			`check ${shownPath(workspace, file)} ${answer.status === 'ok' ? `${String(answer.diagnostics.length)} diagnostics` : answer.reason} ${String(durationMs)} ms`,
		)
		if (answer.status === 'not-checked') {
			return {
				status: 'not-checked',
				reason: answer.reason,
				durationMs,
				...(answer.project === undefined ? {} : { project: answer.project }),
				...(answer.message === undefined ? {} : { message: answer.message }),
			}
		}
		return {
			status: 'ok',
			project: answer.project,
			typescript: answer.typescript,
			durationMs,
			diagnostics: prepareDiagnostics(answer.diagnostics),
		}
	}

	/** The engine, as a caller sees it. */
	const engine: LspEngine = {
		check: async (input) => {
			const started = Date.now()
			const absolute = resolve(input.file)
			const shown = shownPath(workspace, absolute)
			if (!enabled || disposed) {
				return { status: 'unavailable', detail: { reason: 'disabled' }, durationMs: 0 }
			}
			if (!typeScriptAvailable(absolute)) {
				warnOnce('no-typescript', warnNoTypescript(shown))
				return { status: 'unavailable', detail: { reason: 'no-typescript' }, durationMs: Date.now() - started }
			}
			if (off !== undefined) return { status: 'unavailable', detail: off, durationMs: Date.now() - started }
			try {
				return await enqueue(projectKeyFor(absolute), () => runCheck(absolute))
			} catch (error) {
				if (error instanceof Unavailable) {
					return { status: 'unavailable', detail: error.detail, durationMs: Date.now() - started }
				}
				const detail: UnavailableDetail = {
					reason: 'exit',
					code: null,
					signal: null,
					message: error instanceof Error ? error.message : String(error),
				}
				return { status: 'unavailable', detail, durationMs: Date.now() - started }
			}
		},

		status: () => {
			if (!enabled || off !== undefined || disposed) return 'disabled'
			if (starting !== undefined) return 'starting'
			if (client !== undefined && client.alive) return 'ready'
			return 'idle'
		},

		workerPid: () => client?.pid,

		workerStatus: async () => {
			const live = client
			if (live === undefined || !live.alive) return undefined
			try {
				return await live.status()
			} catch {
				return undefined
			}
		},

		toolService: (input) =>
			createDiagnosticsToolService(
				{ workspace, log, check: async (request) => await engine.check(request) },
				input,
			),

		dispose: async () => {
			disposing ??= (async () => {
				disposed = true
				if (idleTimer !== undefined) {
					clearTimeout(idleTimer)
					idleTimer = undefined
				}
				const dying = client
				client = undefined
				record('dispose')
				if (dying === undefined) return
				// The child was asked to leave by `{op:'dispose'}`, then politely, then not.
				closing = true
				try {
					await dying.close({ politeMs: 200, termMs: 1_000 })
				} finally {
					closing = false
				}
			})()
			return await disposing
		},
	}

	return engine
}

/** `<dir>/node_modules/typescript`, as the worker's own walk would find it. */
function holdsTypeScript(directory: string): boolean {
	const packageDir = join(directory, 'node_modules', 'typescript')
	return existsSync(join(packageDir, 'package.json')) || existsSync(join(packageDir, 'lib', 'typescript.js'))
}

/** Does a `typescript` option name a real compiler? (§D.1) */
function hintLooksValid(hint: string): boolean {
	const absolute = resolve(hint)
	if (absolute.endsWith('.js')) return existsSync(absolute)
	if (existsSync(join(absolute, 'lib', 'typescript.js'))) return true
	const packageJson = join(absolute, 'package.json')
	if (existsSync(packageJson)) {
		try {
			const name: unknown = (JSON.parse(readFileSync(packageJson, 'utf8')) as { name?: unknown }).name
			if (name === 'typescript') return true
		} catch {
			return false
		}
	}
	return holdsTypeScript(absolute)
}
