/**
 * `@z1/lsp` — a TypeScript checker for the edits a run makes, and one tool to
 * ask it on demand.
 *
 * It is **not** an LSP client (§A.1). The child loads the workspace's own
 * `typescript` and holds one `ts.LanguageService` per project, because the
 * diagnostics a model reads must be the ones the project's `tsc` would produce —
 * a separately installed server with its own bundled compiler is an opinion the
 * agent and the gate can disagree about, and then nobody can debug it. The
 * measured cost is 1.45 s once per project per runtime and about 245 ms per edit
 * after that (§0.2), which a 6 s deadline bounds.
 *
 * The seam is {@link DiagnosticsEngine}: `check`, `status`, `dispose`. A second
 * engine — a real language server — implements those three and nothing else in
 * this package changes (§A.4). Everything above the seam is here already: the
 * decorator that appends to `write`/`edit`/`apply_patch` results, the four block
 * shapes with their baseline, the caps, the renderer and the tool.
 *
 * Three promises this package keeps, because they are what make it usable:
 *
 * - **A broken checker never breaks an edit.** The append is text; `isError`
 *   cannot change, and a missing compiler is silence plus one `z1: [warn]` line
 *   for the person (§B.4, §D.4).
 * - **Nothing is spawned until a check happens**, and nothing is checked for a
 *   file that is not TypeScript or project-included JavaScript (§A.5, §D.3).
 * - **Silence by default.** A clean edit returns exactly the bytes the module
 *   produced (§B.4 rule 4).
 *
 * `Z1_LSP=0` turns the whole engine off, `Z1_LSP_TIMEOUT_MS` and
 * `Z1_LSP_IDLE_MS` tune the two clocks, and `Z1_LSP_LOG=1` is reserved for the
 * bounded log under `.z1/lsp/` (§D.6, §I.7).
 *
 * @module @z1/lsp
 */

export const PACKAGE = '@z1/lsp'

export {
	DEFAULT_IDLE_MS,
	DEFAULT_TIMEOUT_MS,
	IDLE_ENV,
	LOG_ENV,
	LOG_MAX_BYTES,
	LSP_ENV,
	LSP_GITIGNORE,
	MAX_RESTARTS,
	MAX_TIMEOUT_MS,
	MIN_TIMEOUT_MS,
	RESTART_BACKOFF_MS,
	TIMEOUT_ENV,
	createEngine,
	isLoggingOn,
	lspEnabled,
	lspLogPath,
} from './engine.js'
export type { LspEngine, LspOptions } from './engine.js'

export {
	badFile,
	badMax,
	badSeverity,
	cannotRead,
	notCheckedExcluded,
	notCheckedExtension,
	notCheckedMessage,
	notCheckedNoProject,
	notRegularFile,
	notTextFile,
	outsideWorkspace,
	sessionStore,
	shownPath,
	tooLarge,
	unavailableDisabled,
	unavailableExited,
	unavailableMessage,
	unavailableNoTypescript,
	unavailableProject,
	unavailableTimeout,
	unavailableUntrusted,
} from './errors.js'

export {
	APPEND_MAX_CHARS,
	APPEND_MAX_LINES,
	APPEND_MESSAGE_CHARS,
	SEVERITY_GLYPHS,
	SEVERITY_RANK,
	TOOL_DEFAULT_MAX,
	TOOL_MAX_CHARS,
	TOOL_MAX_LINES,
	TOOL_MESSAGE_CHARS,
	compareDiagnostics,
	countsPhrase,
	diagnosticKey,
	diagnosticLine,
	diffAgainstBaseline,
	filterSeverity,
	groupDigits,
	keysOf,
	normalizeMessage,
	plural,
	prepareDiagnostics,
	renderAppendBlock,
	renderCappedList,
	renderToolAnswer,
} from './render.js'
export type { AppendBlock, AppendBlockInput, BaselineDiff, CappedListInput, ToolAnswerInput } from './render.js'

export {
	CHECKED_EXTENSIONS,
	DIAGNOSTICS_TOOL,
	MAX_FILE_BYTES,
	MAX_PATCH_FILES,
	TOOL_DESCRIPTION,
	TOOL_NAME,
	createDiagnosticsToolService,
} from './service.js'
export type { DiagnosticsSource } from './service.js'

export {
	MAX_WORKER_LINE_BYTES,
	WORKER_POLITE_MS,
	WORKER_STDERR_CHARS,
	WORKER_TERM_MS,
	resolveWorkerPath,
	spawnWorker,
} from './stdio.js'
export type { WorkerSpawnOptions, WorkerTransport, WorkerTransportHandlers } from './stdio.js'

export {
	TRUST_ENV,
	TRUST_FILE_SCHEMA_VERSION,
	checkCompilerTrust,
	compilerDigest,
	compilerTrustPath,
	envTrustsCompiler,
	recordCompilerTrust,
} from './trust.js'
export type { CompilerTrustCheck, CompilerTrustState } from './trust.js'

export { WORKER_STARTUP_MS, WorkerExitError, WorkerFatalError, WorkerProtocolError, createWorkerClient } from './worker-client.js'
export type { WorkerCheckAnswer, WorkerClient, WorkerClientOptions } from './worker-client.js'

export type {
	CheckResult,
	CompilerRefusal,
	Diagnostic,
	DiagnosticsEngine,
	EngineStatus,
	LspLog,
	NotCheckedReason,
	Severity,
	UnavailableDetail,
	UnavailableReason,
	WorkerExit,
	WorkerStatus,
} from './types.js'

import { createEngine, type LspEngine, type LspOptions } from './engine.js'

/**
 * Build the engine a `Runtime` holds.
 *
 * The one export `bootstrap` uses (§H.1): one engine per runtime, created beside
 * the MCP supervisor and disposed in `close()`. It spawns nothing now, so a
 * runtime in a workspace with no TypeScript files costs one object.
 */
export function createLsp(options: LspOptions): LspEngine {
	return createEngine(options)
}
