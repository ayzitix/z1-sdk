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
 * Every failure a checker can have is one of seven, and each has one answer:
 *
 * | what happened | what the engine does |
 * | --- | --- |
 * | no `typescript` above the file | answers `no-typescript` without spawning; one warning per session (§D.4) |
 * | the workspace's own `typescript` is untrusted | answers `untrusted` without spawning: a compiler runs code, so it runs only when a person said so; one warning per session (`trust.ts`) |
 * | the child exits on its own | the answer says `exit`; the next check restarts, up to `MAX_RESTARTS`, 500 ms apart |
 * | the child never answers `initialize` | killed at the startup cap and disabled for the session, like a hang: a start that already cost the cap is not retried |
 * | a check misses the deadline | kills the child and disables the engine for the session: a hang that already cost 6 s does not get three more tries |
 * | the fifth start of the session | refused: `exhausted`, disabled for the session |
 * | the workspace's own config is unreadable | `project-error`, with the compiler's message |
 *
 * `Z1_LSP=0` disables the whole engine before any of that: no child, no block,
 * and the tool answers `unavailable: diagnostics are off (Z1_LSP=0)`.
 *
 * @module @z1/lsp/engine
 */

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

import type { ToolService } from '@z1/runtime'

import {
	shownPath,
	warnExhausted,
	warnExited,
	warnNoTypescript,
	warnProject,
	warnStartTimeout,
	warnTimeout,
	warnUntrusted,
} from './errors.js'
import { prepareDiagnostics } from './render.js'
import { createDiagnosticsToolService } from './service.js'
import { resolveWorkerPath, spawnWorker } from './stdio.js'
import {
	checkCompilerTrust,
	compilerTrustPath,
	envTrustsCompiler,
	recordCompilerTrust,
} from './trust.js'
import type {
	CheckResult,
	CompilerRefusal,
	DiagnosticsEngine,
	EngineStatus,
	LspLog,
	UnavailableDetail,
	WorkerExit,
	WorkerStatus,
} from './types.js'
import {
	WORKER_STARTUP_MS,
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

/** The optional log's cap, in bytes, per project (§D.6). */
export const LOG_MAX_BYTES = 64 * 1024

/**
 * The ignore file every `.z1` subdirectory carries, written once.
 *
 * A log records the user's own code — paths, compiler messages, the child's
 * stderr — and `git add -A` in a fresh workspace is one keystroke away, so this
 * is not optional decoration (§B.1).
 */
export const LSP_GITIGNORE = '*\n!.gitignore\n'

/**
 * The log file of one project root: `.z1/lsp/<project-hash>.log` (§D.6).
 *
 * The name is `sha1(root)`'s first eight hex digits — the same token
 * `@z1/session/paths` names a project with — and not one `checker.log` for the
 * workspace: a workspace holds several tsconfig projects, and two of them
 * interleaving their checks in one file is the failure the hash exists to
 * prevent. Short enough to read in a listing, wide enough that two projects of
 * one workspace cannot collide.
 */
export function lspLogPath(workspace: string, project: string): string {
	const hash = createHash('sha1').update(project).digest('hex').slice(0, 8)
	return join(resolve(workspace), '.z1', 'lsp', `${hash}.log`)
}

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
	 *
	 * **Naming it is the consent.** The workspace cannot set this option, so a
	 * compiler that comes from here is not the workspace's own toolchain and is
	 * not gated on the trust store; the walk below the edited file is.
	 */
	readonly typescript?: string
	/** Override the child bootstrap. Tests use it to spawn a stub (§G 16, 17). */
	readonly workerPath?: string
	/**
	 * Override the trust store (`Z1_TRUST_FILE`).
	 *
	 * Defaults to `$Z1_TRUST_FILE`, else `$XDG_CONFIG_HOME/z1/trust.json`, else
	 * `~/.config/z1/trust.json` — the file `z1 hooks trust` writes, because a
	 * person should have one place to look (`trust.ts`).
	 */
	readonly trustPath?: string
	/** Override the deadline (`Z1_LSP_TIMEOUT_MS`). */
	readonly timeoutMs?: number
	/**
	 * Override the handshake cap (`WORKER_STARTUP_MS`): how long the child gets to
	 * say `{ready:true}` before it is killed.
	 *
	 * A workspace's own cold compiler needs the 15 s; a stub that is meant to hang
	 * does not, so a test can assert what the cap answers without spending it.
	 */
	readonly startupMs?: number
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

/** The compiler one check would run, or why it will not. */
type Compiler =
	| {
			readonly kind: 'compiler'
			/** What the child is told to load: the host's hint, or the entry file. */
			readonly load: string
			/** The compiler as a sentence names it, absolute. */
			readonly path: string
	  }
	| { readonly kind: 'refused'; readonly path: string; readonly refusal: CompilerRefusal }
	| { readonly kind: 'none' }

/** One trust decision, kept beside the bytes it was made about. */
interface Vetted {
	readonly size: number
	readonly mtimeMs: number
	/** Absent when the compiler may run; the refusal otherwise. */
	readonly refusal?: CompilerRefusal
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
	// The session's own cap, read here rather than assumed downstream: the answer
	// a hung start gets quotes the number that actually expired.
	const startupMs = options.startupMs ?? WORKER_STARTUP_MS
	const idleMs =
		options.idleMs ?? clampMs(env[IDLE_ENV], DEFAULT_IDLE_MS, 0, Number.MAX_SAFE_INTEGER)
	const enabled = lspEnabled(env)
	// `Z1_LSP_LOG=1` writes the bounded record of §D.6: the child's stderr and one
	// line per check, in `.z1/lsp/<project-hash>.log`, truncated when this engine
	// first writes to that project's file and kept under 64 KiB. It exists so that
	// "the checker says nothing and I do not know why" is answerable without a
	// debugger, and nothing the agent reads ever comes from it.
	const logOn = isLoggingOn(env)
	// One word from a person, read once: whether this process may run the
	// workspace's own compiler, and the store that remembers such a word.
	const trustsDirectory = envTrustsCompiler(env)
	const trustPath = options.trustPath ?? compilerTrustPath(env)
	/** Project roots whose log this engine has already opened, and truncated. */
	const openLogs = new Set<string>()
	/** The project the log was last written for; a line with no file of its own lands here. */
	let currentProject: string | undefined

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
	/** `directory → the compiler its walk found, or none`, so a second edit is a map hit. */
	const compilersSeen = new Map<string, string | null>()
	/** `compiler → the decision and the bytes it was made about`, so hashing is once per change. */
	const vetted = new Map<string, Vetted>()
	let hintChecked: boolean | undefined

	/**
	 * Append one line to the optional log, truncating a project's file on first
	 * use (§D.6).
	 *
	 * The file belongs to the **project** the line is about, so a workspace with
	 * two tsconfigs gets two logs and neither reader is handed the other's checks.
	 * A line with no file of its own — the child dying, a dispose — goes to the
	 * project this engine touched last, which is the one a reader is looking at;
	 * the child is shared by every project, so those lines belong to whichever
	 * file explains the silence being investigated.
	 */
	function record(line: string, project?: string): void {
		if (!logOn) return
		const key = project ?? currentProject ?? workspace
		currentProject = key
		try {
			const file = logFileFor(key)
			appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
			if (statSync(file).size > LOG_MAX_BYTES) {
				const kept = readFileSync(file, 'utf8').slice(-Math.floor(LOG_MAX_BYTES / 2))
				writeFileSync(file, kept.slice(kept.indexOf('\n') + 1))
			}
		} catch {
			// A log that cannot be written is not a checker that cannot answer.
		}
	}

	/**
	 * The log file of `project`, created before the first byte lands in it.
	 *
	 * The header is written with `writeFileSync`, so a log an earlier session left
	 * under the same hash is truncated here — the "truncated on start" of §D.6,
	 * applied to the file being started rather than to one directory-wide file. The
	 * `.gitignore` goes in first and only when it is missing: it is written once,
	 * beside the directory, and every later session finds it there.
	 */
	function logFileFor(project: string): string {
		const file = lspLogPath(workspace, project)
		if (openLogs.has(file)) return file
		const directory = dirname(file)
		mkdirSync(directory, { recursive: true })
		const ignore = join(directory, '.gitignore')
		if (!existsSync(ignore)) writeFileSync(ignore, LSP_GITIGNORE, { mode: 0o600 })
		writeFileSync(file, `# z1 lsp ${new Date().toISOString()} ${project}\n`)
		openLogs.add(file)
		return file
	}

	/** Emit a warning once per session per reason (§D.5). */
	function warnOnce(key: string, message: string, project?: string): void {
		if (warned.has(key)) return
		warned.add(key)
		log('warn', message)
		record(`warn ${message}`, project)
	}

	/**
	 * The compiler this check would run, or why it may not.
	 *
	 * Asked *here*, before any child exists, for the two reasons §D.3 has: a
	 * workspace without a compiler is silence in the append path and one warning
	 * for the person (§D.4 row 1), and a compiler nobody trusted must not cost a
	 * spawn — let alone the 15 s handshake — to find out that it will not run.
	 *
	 * Resolution reads and never executes: `require.resolve` is a `stat` walk over
	 * `package.json` fields, so deciding *whether* the workspace's toolchain runs
	 * is free of the very thing the decision is about.
	 */
	function compilerFor(file: string): Compiler {
		if (typeScriptHint !== undefined) {
			hintChecked ??= hintLooksValid(typeScriptHint)
			if (!hintChecked) return { kind: 'none' }
			// The host named this compiler, and a workspace cannot set the option:
			// the naming is the consent, which is what makes the tests' own build
			// (§G) run without a record.
			return { kind: 'compiler', load: typeScriptHint, path: resolve(typeScriptHint) }
		}
		const path = compilerAbove(file)
		if (path === null) return { kind: 'none' }
		const refusal = refusalFor(path)
		if (refusal !== undefined) return { kind: 'refused', path, refusal }
		return { kind: 'compiler', load: path, path }
	}

	/** The nearest `node_modules/typescript` entry above a file, or `null`. */
	function compilerAbove(file: string): string | null {
		const directory = dirname(file)
		const known = compilersSeen.get(directory)
		if (known !== undefined) return known
		const found = resolveTypeScriptFrom(directory)
		compilersSeen.set(directory, found)
		return found
	}

	/**
	 * May those bytes run?
	 *
	 * The digest is computed once per (size, mtime) pair: hashing 9 MB of
	 * `typescript.js` on every edit would put a tax on the hot path for a file two
	 * edits cannot change between them. `Z1_TRUST_CONFIG=1` is the person's yes —
	 * and the moment the digest is written down, so the next process is not asked
	 * again (`trust.ts`).
	 */
	function refusalFor(path: string): CompilerRefusal | undefined {
		let size = 0
		let mtimeMs = 0
		try {
			const stats = statSync(path)
			size = stats.size
			mtimeMs = stats.mtimeMs
		} catch {
			// A compiler that cannot be stat-ed cannot be vetted either.
			return 'untrusted'
		}
		const known = vetted.get(path)
		if (known !== undefined && known.size === size && known.mtimeMs === mtimeMs) return known.refusal
		const check = checkCompilerTrust({ compiler: path, trustPath })
		if (check.warning !== undefined) warnOnce('trust-store', check.warning)
		let refusal: CompilerRefusal | undefined = check.state === 'trusted' ? undefined : check.state
		if (refusal !== undefined && trustsDirectory) {
			try {
				recordCompilerTrust({ compiler: path, trustPath })
			} catch {
				// A record that cannot be stored still leaves this process as trusted
				// as the person asked for; the next run asks again.
			}
			refusal = undefined
		}
		const decision: Vetted = refusal === undefined ? { size, mtimeMs } : { size, mtimeMs, refusal }
		vetted.set(path, decision)
		return refusal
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

	/**
	 * The root of the project a file belongs to: the directory that owns its
	 * `tsconfig.json`/`jsconfig.json`, or the workspace when none was found.
	 *
	 * This, not the config's path, is what the log is named after: it is the project
	 * as a person names it, and it is stable across a rename of the config.
	 */
	function projectRootFor(file: string): string {
		const key = projectKeyFor(file)
		return key === workspace ? workspace : dirname(key)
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
	function recordDeath(death: Death, project?: string): void {
		lastDeath = death
		record(`death ${goneKey(death.detail)}${death.tail.length > 0 ? ` ${death.tail}` : ''}`, project)
		const head = death.detail.message
		const parts = [head, death.tail].filter((part): part is string => part !== undefined && part !== '')
		warnOnce(
			`death:${goneKey(death.detail)}`,
			warnExited(death.detail, parts.join(' — '), death.beforeReady),
			project,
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

	/**
	 * Spawn the child, telling it which compiler to load.
	 *
	 * The path is always handed over rather than left to the child's own walk:
	 * the child then requires exactly the bytes this process vetted, so consent
	 * and load are one decision and there is no second walk that could disagree
	 * with the first (`worker.ts`).
	 */
	async function start(compiler: string): Promise<WorkerClient> {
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
			transport = spawnWorker({ workspace, workerPath, typescript: compiler })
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
			startupMs,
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
			if (error instanceof WorkerProtocolError && error.code === 'start-timeout') {
				// The child never said `{ready:true}`, so there is no exit to report: it
				// is killed here, and the answer names the cap instead of a code the kill
				// does not have. A start that already cost the cap gets no further tries,
				// which is the one difference from a child that exited before ready.
				if (!spawned.exited) await live.kill()
				const detail: UnavailableDetail = { reason: 'timeout', ms: startupMs }
				off = detail
				warnOnce('start-timeout', warnStartTimeout(startupMs))
				record(`start-timeout ${String(startupMs)} ms`)
				throw new Unavailable(detail)
			}
			const exit = await settleExit(live)
			if (!spawned.exited) await live.kill()
			const death = deathOf(error, exit, spawned.stderrTail())
			recordDeath({ ...death, beforeReady: true })
			throw new Unavailable(death.detail)
		}
		return live
	}

	async function ensureClient(compiler: string): Promise<WorkerClient> {
		if (disposed) throw new Unavailable({ reason: 'disabled' })
		if (off !== undefined) throw new Unavailable(off)
		if (client !== undefined && client.alive) return client
		if (starting !== undefined) return await starting
		starting = start(compiler)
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

	async function runCheck(
		file: string,
		compiler: string,
		project: string,
	): Promise<CheckResult> {
		const started = Date.now()
		let current: WorkerClient
		try {
			current = await ensureClient(compiler)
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
				warnOnce('timeout', warnTimeout(timeoutMs), project)
				const answer = await giveUp(current, detail)
				return { ...answer, durationMs: Date.now() - started }
			}
			if (error instanceof WorkerProtocolError) {
				// The child is alive and said why: a project it cannot read is one
				// sentence, not a dead checker (§D.4 row 6).
				const config = projectKeyFor(file)
				warnOnce(`project:${config}`, warnProject(config, error.message), project)
				return {
					status: 'unavailable',
					detail: { reason: 'project-error', project: config, message: error.message },
					durationMs: Date.now() - started,
				}
			}
			const exit = await settleExit(current)
			const death = deathOf(error, exit, current.stderrTail())
			recordDeath(death, project)
			if (client === current) client = undefined
			return { status: 'unavailable', detail: death.detail, durationMs: Date.now() - started }
		}
		touchIdle()
		const durationMs = Math.max(0, Date.now() - started)
		record(
			`check ${shownPath(workspace, file)} ${answer.status === 'ok' ? `${String(answer.diagnostics.length)} diagnostics` : answer.reason} ${String(durationMs)} ms`,
			project,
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
			const project = projectRootFor(absolute)
			const compiler = compilerFor(absolute)
			if (compiler.kind === 'none') {
				warnOnce('no-typescript', warnNoTypescript(shown), project)
				return { status: 'unavailable', detail: { reason: 'no-typescript' }, durationMs: Date.now() - started }
			}
			if (compiler.kind === 'refused') {
				// The workspace's own toolchain, never loaded: the answer names the day
				// it changed or the fact that nobody approved it, and the person hears
				// about it once per session rather than once per edit.
				warnOnce(
					'untrusted',
					warnUntrusted(shownPath(workspace, compiler.path), compiler.refusal),
					project,
				)
				return {
					status: 'unavailable',
					detail: { reason: 'untrusted', typescript: compiler.path, trust: compiler.refusal },
					durationMs: Date.now() - started,
				}
			}
			if (off !== undefined) return { status: 'unavailable', detail: off, durationMs: Date.now() - started }
			try {
				return await enqueue(project, () => runCheck(absolute, compiler.load, project))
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

/** `<dir>/node_modules/typescript`, as a project's `tsc` would find it. */
function holdsTypeScript(directory: string): boolean {
	const packageDir = join(directory, 'node_modules', 'typescript')
	return existsSync(join(packageDir, 'package.json')) || existsSync(join(packageDir, 'lib', 'typescript.js'))
}

/** Resolution only reads `package.json` fields; nothing in `typescript` is loaded. */
const resolveRequire = createRequire(import.meta.url)

/**
 * The `typescript` entry a directory's own walk reaches, or `null`.
 *
 * `require.resolve` from a list of start directories is exactly the walk a
 * project's `tsc` does — `node_modules` upward, honouring the package's `main`
 * and `exports` — and it answers with the file the child will `require`, which is
 * the file whose bytes get a digest. Resolving is not loading.
 */
function resolveTypeScriptFrom(directory: string): string | null {
	try {
		return resolveRequire.resolve('typescript', { paths: [directory] })
	} catch {
		return null
	}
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
