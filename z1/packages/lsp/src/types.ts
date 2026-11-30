/**
 * The shapes that cross a boundary, and nothing else.
 *
 * The one that matters is {@link DiagnosticsEngine}: a check names a file and
 * answers a **status**, never a throw. A missing compiler, a dead child and a
 * hang are ordinary answers here, because each of them is something a model has
 * to read as a fact about its edit rather than as a failure of its tool call
 * (§C.4, §D.4). {@link CheckResult} is that answer, and it is deliberately a
 * discriminated union: a caller cannot read `diagnostics` off a `not-checked`
 * answer without narrowing first, which is what keeps the append path from
 * rendering a reason as an empty problem list.
 *
 * A second engine — a real language server — implements {@link DiagnosticsEngine}
 * and needs nothing else from this package: the decorator, the renderer, the
 * caps and the baseline diff are all written against these four members (§A.4).
 *
 * Positions are **1-based**, line and column, in UTF-16 code units: the unit
 * TypeScript reports and the unit every editor shows. The worker adds the 1 to
 * TypeScript's 0-based `LineAndCharacter` exactly once, at the wire (`worker.ts`),
 * so nothing downstream has to remember which convention it is holding (§D.1).
 *
 * @module @z1/lsp/types
 */

/** The four categories TypeScript reports, in the order a reader cares about. */
export type Severity = 'error' | 'warning' | 'suggestion' | 'info'

/**
 * One diagnostic, already flattened for a transcript line.
 *
 * `message` is the compiler's own words and may still hold newlines and control
 * characters: the renderer is the only place they are collapsed, because one
 * diagnostic must never become two lines (§E.3).
 */
export interface Diagnostic {
	/** 1-based line. */
	readonly line: number
	/** 1-based column, in UTF-16 code units. */
	readonly col: number
	/** 1-based line of the end of the range. */
	readonly endLine: number
	/** 1-based column of the end of the range. */
	readonly endCol: number
	readonly severity: Severity
	/** `TS2322`, or `''` for the rare diagnostic with no code. */
	readonly code: string
	readonly message: string
}

/** Why a file was not checked. Silence in the append path; a sentence in the tool. */
export type NotCheckedReason =
	/** No `tsconfig.json`/`jsconfig.json` above the file. */
	| 'no-project'
	/** A project exists and does not include this file (`include`/`files`/`exclude`). */
	| 'not-in-project'
	/** The extension is not one this engine checks (the tool's own gate, §A.5). */
	| 'extension'
	/** The worker could not read the file at all (vanished, became binary). */
	| 'unreadable'

/** Why no checker could answer. Every one of these is an answer, not a throw. */
export type UnavailableReason =
	/** `Z1_LSP=0`: the engine never spawns. */
	| 'disabled'
	/** No `node_modules/typescript` above the file, or no `typescript` option. */
	| 'no-typescript'
	/**
	 * There is a compiler, and loading it would run the workspace's code: it is
	 * untrusted, or it changed since it was trusted (§`@z1/lsp/trust`).
	 */
	| 'untrusted'
	/** The child exited or was killed. */
	| 'exit'
	/** The child did not answer within the check deadline. */
	| 'timeout'
	/** The workspace's `tsconfig.json`/`jsconfig.json` could not be parsed. */
	| 'project-error'
	/** `MAX_RESTARTS` was spent: the fifth start of this session is refused. */
	| 'exhausted'

/**
 * Everything the sentences of §C.4 and §D.4 need to name the failure.
 *
 * Optional rather than a union because each sentence uses a different subset and
 * a builder that receives the wrong one still produces a true sentence; the
 * alternative — six variants of `UnavailableReason` — would make every caller
 * switch twice.
 */
export interface UnavailableDetail {
	readonly reason: UnavailableReason
	/** The child's real exit code, `null` when it died from a signal. */
	readonly code?: number | null
	/** The signal that killed it (`SIGKILL`, `SIGTERM`). */
	readonly signal?: string | null
	/** Milliseconds actually waited, for the timeout sentence. */
	readonly ms?: number
	/** The project file that could not be parsed, absolute. */
	readonly project?: string
	/** The worker's own message, when it has one worth showing. */
	readonly message?: string
	/** How many times the checker was started, for the exhausted sentence. */
	readonly starts?: number
	/** The compiler that was refused, absolute; set for `untrusted`. */
	readonly typescript?: string
	/** Why the compiler was refused: never trusted, or changed since it was. */
	readonly trust?: CompilerRefusal
}

/**
 * The two refusals a workspace compiler can get (§`@z1/lsp/trust`).
 *
 * They are distinct states rather than one, because they are distinct facts:
 * `untrusted` means nobody ever approved this directory, `changed` means the
 * bytes are not the ones that were approved.
 */
export type CompilerRefusal = 'untrusted' | 'changed'

/** What one check answered. */
export type CheckResult =
	| {
			readonly status: 'ok'
			/** The project that judged the file, absolute. */
			readonly project: string
			/** The workspace's compiler version, as the child loaded it. */
			readonly typescript: string
			/** The engine's own duration for this check. */
			readonly durationMs: number
			readonly diagnostics: readonly Diagnostic[]
	  }
	| {
			readonly status: 'not-checked'
			readonly reason: NotCheckedReason
			readonly durationMs: number
			/** Set for `not-in-project`: the project that does not include the file. */
			readonly project?: string
			/** Set for `unreadable`: the worker's one-line explanation. */
			readonly message?: string
	  }
	| {
			readonly status: 'unavailable'
			readonly detail: UnavailableDetail
			readonly durationMs: number
	  }

/** The four states a caller may observe, and no others. */
export type EngineStatus = 'idle' | 'starting' | 'ready' | 'disabled'

/**
 * The seam (§A.4).
 *
 * Three methods, because that is the whole contract: check one file, say what
 * state you are in, and stop. A second engine implements the same three and
 * nothing else in this package changes.
 */
export interface DiagnosticsEngine {
	/** Check one file. Absolute path; never throws for a checker that cannot answer. */
	check(input: { readonly file: string }): Promise<CheckResult>
	status(): EngineStatus
	dispose(): Promise<void>
}

/** Where a log line goes: `serviceLog` in `bootstrap`, a collector in a test. */
export type LspLog = (level: 'info' | 'warn', message: string) => void

/** The child's exit, as the transport saw it. */
export interface WorkerExit {
	readonly code: number | null
	readonly signal: NodeJS.Signals | null
}

/** What the child answers to `{op:'status'}`, for tests and a person debugging. */
export interface WorkerStatus {
	readonly projects: readonly { readonly path: string; readonly files: number }[]
	readonly parses: number
	readonly checks: number
	readonly typescript: string
}
