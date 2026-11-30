/**
 * The request half of the protocol: ids, the `ready` handshake, and the three
 * verbs — `check`, `status`, `dispose` (§D.1).
 *
 * Every answer is validated as it arrives, because a child's stdout is as
 * untrusted as any other wire: a stub in a test, a Node warning printed to the
 * wrong stream, or a future engine can all put something else there. A malformed
 * answer is a `checker-error`, never a silent `[]` — "no problems" is the one
 * answer that must never be invented (§D.4).
 *
 * Nothing here decides *policy*. The deadline, the restart budget and the idle
 * timer live in `engine.ts`, so this file stays a client and can be pointed at
 * any transport that speaks the four messages.
 *
 * @module @z1/lsp/worker-client
 */

import type { Diagnostic, Severity, WorkerExit, WorkerStatus } from './types.js'
import type { WorkerTransport } from './stdio.js'

/** How long the child gets to say `{ready:true}` (§D.3). */
export const WORKER_STARTUP_MS = 15_000

/** The child answered `{"fatal":…}` and will exit. */
export class WorkerFatalError extends Error {
	readonly reason: string

	constructor(reason: string, message: string) {
		super(message)
		this.name = 'WorkerFatalError'
		this.reason = reason
	}
}

/** The child exited while a request was in flight. */
export class WorkerExitError extends Error {
	readonly exit: WorkerExit

	constructor(exit: WorkerExit) {
		super(`the checker exited (code ${String(exit.code ?? 0)})`)
		this.name = 'WorkerExitError'
		this.exit = exit
	}
}

/** The child answered, and the answer was not a shape this package understands. */
export class WorkerProtocolError extends Error {
	readonly code: string

	constructor(code: string, message: string) {
		super(message)
		this.name = 'WorkerProtocolError'
		this.code = code
	}
}

/** A `check` that has an answer: the file was judged, or there was nothing to judge. */
export type WorkerCheckAnswer =
	| {
			readonly status: 'ok'
			readonly project: string
			readonly typescript: string
			readonly durationMs: number
			readonly diagnostics: readonly Diagnostic[]
	  }
	| {
			readonly status: 'not-checked'
			readonly reason: 'no-project' | 'not-in-project' | 'unreadable' | 'extension'
			readonly project?: string
			readonly message?: string
	  }

/** What one client exposes. Policy-free on purpose. */
export interface WorkerClient {
	readonly pid: number | undefined
	/** True while the child is alive and the handshake finished. */
	readonly alive: boolean
	/** Resolve when the child is ready; reject with `WorkerFatalError`/`WorkerExitError`. */
	ready(): Promise<{ readonly typescript: string }>
	check(file: string): Promise<WorkerCheckAnswer>
	status(): Promise<WorkerStatus>
	/** Close stdin, then signal. Idempotent. */
	close(options?: { readonly politeMs?: number; readonly termMs?: number }): Promise<void>
	/** Stop now: SIGTERM, one second, SIGKILL. */
	kill(): Promise<void>
	stderrTail(): string
	/** The `{"fatal":…}` line, when the child printed one. */
	fatal(): string | undefined
	/** Resolve once the child is gone (immediately if it already is). */
	exited(): Promise<WorkerExit>
}

/** What the client needs from its transport. */
export interface WorkerClientOptions {
	readonly startupMs?: number
	/** Called once, when the child leaves, whoever asked for it. */
	readonly onExit?: (record: WorkerExit) => void
}

interface Pending {
	readonly resolve: (value: unknown) => void
	readonly reject: (error: unknown) => void
}

/** Build a client over one live child. */
export function createWorkerClient(
	transport: WorkerTransport,
	options: WorkerClientOptions = {},
): WorkerClient {
	const startupMs = options.startupMs ?? WORKER_STARTUP_MS
	const pending = new Map<number, Pending>()
	let nextId = 1
	let readyInfo: { readonly typescript: string } | undefined
	let exitRecord: WorkerExit | undefined
	let fatalLine: string | undefined
	let resolveReady: (value: { readonly typescript: string }) => void = () => undefined
	let rejectReady: (error: unknown) => void = () => undefined
	const readyPromise = new Promise<{ readonly typescript: string }>((resolve, reject) => {
		resolveReady = resolve
		rejectReady = reject
	})

	const client: WorkerClient = {
		get pid() {
			return transport.pid
		},
		get alive() {
			return readyInfo !== undefined && !transport.exited
		},
		ready: async () => {
			if (readyInfo !== undefined) return readyInfo
			const timer = setTimeout(() => {
				rejectReady(new WorkerProtocolError('start-timeout', `the checker did not start within ${String(startupMs)} ms`))
			}, startupMs)
			timer.unref?.()
			try {
				return await readyPromise
			} finally {
				clearTimeout(timer)
			}
		},
		check: async (file) => {
			const answer = await request({ op: 'check', file })
			return parseCheckAnswer(answer)
		},
		status: async () => {
			const answer = await request({ op: 'status' })
			return parseStatus(answer)
		},
		close: async (closeOptions) => {
			transport.send({ id: nextId++, op: 'dispose' })
			await transport.close(closeOptions)
		},
		kill: async () => {
			await transport.kill()
		},
		stderrTail: () => transport.stderrTail(),
		fatal: () => fatalLine,
		exited: async () => await transport.whenExited(),
	}

	function request(message: Record<string, unknown>): Promise<unknown> {
		if (exitRecord !== undefined) return Promise.reject(new WorkerExitError(exitRecord))
		const id = nextId++
		const answer = new Promise<unknown>((resolve, reject) => {
			pending.set(id, { resolve, reject })
		})
		if (!transport.send({ id, ...message })) {
			pending.delete(id)
			return Promise.reject(new WorkerExitError(exitRecord ?? { code: null, signal: null }))
		}
		return answer
	}

	// Messages arrive through the transport's own handler, installed here.
	const handler = (value: unknown): void => {
		if (typeof value !== 'object' || value === null) return
		const message = value as Record<string, unknown>
		if (message['ready'] === true) {
			const typescript = typeof message['typescript'] === 'string' ? message['typescript'] : ''
			readyInfo = { typescript }
			resolveReady(readyInfo)
			return
		}
		if (typeof message['fatal'] === 'string') {
			const detail = typeof message['message'] === 'string' ? message['message'] : ''
			fatalLine = detail
			rejectReady(new WorkerFatalError(message['fatal'], detail))
			return
		}
		const id = message['id']
		if (typeof id !== 'number') return
		const waiting = pending.get(id)
		if (waiting === undefined) return
		pending.delete(id)
		if (message['ok'] === true) {
			waiting.resolve(message['result'])
			return
		}
		const error = message['error']
		if (typeof error === 'object' && error !== null) {
			const record = error as Record<string, unknown>
			const code = typeof record['code'] === 'string' ? record['code'] : 'checker-error'
			const text = typeof record['message'] === 'string' ? record['message'] : 'the checker failed'
			waiting.reject(new WorkerProtocolError(code, text))
			return
		}
		waiting.reject(new WorkerProtocolError('checker-error', 'the checker answered without a result'))
	}

	transport.handlers({
		message: handler,
		exit: (record) => {
			exitRecord = record
			rejectReady(new WorkerExitError(record))
			for (const waiting of pending.values()) waiting.reject(new WorkerExitError(record))
			pending.clear()
			options.onExit?.(record)
		},
		overflow: (bytes) => {
			const record: WorkerExit = { code: null, signal: null }
			exitRecord = record
			rejectReady(new WorkerFatalError('frame', `the checker wrote a line over ${String(bytes)} bytes`))
			void transport.kill()
		},
	})

	return client
}

function parseCheckAnswer(value: unknown): WorkerCheckAnswer {
	if (typeof value !== 'object' || value === null) {
		throw new WorkerProtocolError('checker-error', 'the checker answered with something other than a result')
	}
	const record = value as Record<string, unknown>
	const status = record['status']
	if (status === 'ok') {
		const diagnostics = Array.isArray(record['diagnostics'])
			? record['diagnostics'].map(parseDiagnostic).filter((entry): entry is Diagnostic => entry !== undefined)
			: []
		return {
			status: 'ok',
			project: typeof record['project'] === 'string' ? record['project'] : '',
			typescript: typeof record['typescript'] === 'string' ? record['typescript'] : '',
			durationMs: numberOr(record['durationMs'], 0),
			diagnostics,
		}
	}
	if (status === 'not-checked') {
		const reason = record['reason']
		const known =
			reason === 'no-project' || reason === 'not-in-project' || reason === 'unreadable' || reason === 'extension'
		return {
			status: 'not-checked',
			reason: known ? reason : 'unreadable',
			...(typeof record['project'] === 'string' ? { project: record['project'] } : {}),
			...(typeof record['message'] === 'string' ? { message: record['message'] } : {}),
		}
	}
	throw new WorkerProtocolError('checker-error', `the checker answered status "${String(status)}"`)
}

/** One wire diagnostic, or `undefined` when it is not one. */
function parseDiagnostic(value: unknown): Diagnostic | undefined {
	if (typeof value !== 'object' || value === null) return undefined
	const record = value as Record<string, unknown>
	const severity = record['severity']
	const known: Severity =
		severity === 'warning' || severity === 'suggestion' || severity === 'info' ? severity : 'error'
	return {
		line: numberOr(record['line'], 1),
		col: numberOr(record['col'], 1),
		endLine: numberOr(record['endLine'], 1),
		endCol: numberOr(record['endCol'], 1),
		severity: known,
		code: typeof record['code'] === 'string' ? record['code'] : '',
		message: typeof record['message'] === 'string' ? record['message'] : '',
	}
}

function parseStatus(value: unknown): WorkerStatus {
	const record = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
	const projects = Array.isArray(record['projects'])
		? record['projects'].flatMap((entry) => {
				if (typeof entry !== 'object' || entry === null) return []
				const project = entry as Record<string, unknown>
				return [
					{
						path: typeof project['path'] === 'string' ? project['path'] : '',
						files: numberOr(project['files'], 0),
					},
				]
			})
		: []
	return {
		projects,
		parses: numberOr(record['parses'], 0),
		checks: numberOr(record['checks'], 0),
		typescript: typeof record['typescript'] === 'string' ? record['typescript'] : '',
	}
}

function numberOr(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
