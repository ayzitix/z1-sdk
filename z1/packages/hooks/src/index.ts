/**
 * `@z1/hooks`: lifecycle hooks — a command that runs on a tool call, a prompt
 * or the end of a turn, and can only ever *narrow* what the run may do.
 *
 * Five events and no others: `SessionStart`, `UserPromptSubmit`, `PreToolUse`,
 * `PostToolUse`, `Stop`. A hook is a child process, never an in-process
 * callback, so it has a deadline, a process group and a byte cap, and it is code
 * the person trusted with `z1 hooks trust` — it can do anything the person can.
 * What z1 guarantees is narrower and checkable: a hook cannot *decide* a
 * permission (`deny` is the only decision the schema has), cannot run from a
 * workspace file that is not trusted, cannot see a secret, and cannot make a
 * tool callable that the run, the session or the grant does not already allow.
 *
 * The barrel is also where the §C.1 numbers live, so a test imports them rather
 * than copying them and drifting.
 *
 * @module @z1/hooks
 */

export const PACKAGE = '@z1/hooks'

export {
	HOOKS_CONFIG_SCHEMA_VERSION,
	HOOK_ASYNC_EVENTS,
	HOOK_BLOCKING_EVENTS,
	HOOK_DEFAULT_MAX_OUTPUT_BYTES,
	HOOK_DEFAULT_TIMEOUT_MS,
	HOOK_EVENTS,
	HOOK_MAX_ARGS,
	HOOK_MAX_ARG_CHARS,
	HOOK_MAX_COMMAND_DISPLAY_CHARS,
	HOOK_MAX_OUTPUT_BYTES,
	HOOK_MAX_STATUS_MESSAGE_CHARS,
	HOOK_MAX_TIMEOUT_MS,
	HOOK_MAX_TOOL_NAMES,
	HOOK_MIN_OUTPUT_BYTES,
	HOOK_TOOL_EVENTS,
	HooksConfigError,
	hooksUserConfigPath,
	hooksWorkspaceConfigPath,
	loadHooksConfig,
	readHooksDocument,
	relativeName,
	resolvePath,
} from './config.ts'
export type {
	HookDefaults,
	HookEvent,
	HookKind,
	HookOnError,
	HookSpec,
	HooksConfig,
	HooksConfigFile,
	HooksFileKind,
	HooksFileTrust,
	LoadHooksConfigOptions,
} from './config.ts'

export {
	TRUST_FILE_SCHEMA_VERSION,
	canonicalJson,
	checkHookTrust,
	forgetHookTrust,
	hookConfigDigest,
	hooksTrustPath,
	readTrustStore,
	recordHookTrust,
} from './trust.ts'
export type {
	HookTrustRecord,
	HookTrustState,
	HookTrustStore,
	ReadTrustStoreResult,
} from './trust.ts'

export {
	HOOK_MUTATING_TOOLS,
	HOOK_MAX_CONTEXT_CHARS,
	HOOK_MAX_CONTEXT_CHARS_PER_CALL,
	HOOK_MAX_DIAGNOSTICS_CHARS,
	HOOK_MAX_MESSAGE_CHARS,
	HOOK_MAX_REASON_CHARS,
	HOOK_MAX_RESPONSE_CHARS,
	HOOK_PATH_ARGUMENT_KEYS,
	HOOK_PAYLOAD_SCHEMA_VERSION,
	clipWithMarker,
	encodeHookPayload,
	hookBasePayload,
	hookFilePath,
	insideWorkspace,
	postToolPayload,
	preToolPayload,
	responseFor,
	sessionStartPayload,
	stopPayload,
	toolResponseText,
	userPromptPayload,
} from './payload.ts'
export type {
	HookPayload,
	HookPayloadContext,
	SessionStartSource,
} from './payload.ts'

export { HOOK_MATCH_ALL, compileHookMatcher, displayHookMatcher, hookMatcherMatches } from './matcher.ts'

export { formatHookContext, parseHookStdout, tailOf } from './stdout.ts'
export type { HookContextEntry, HookDecision, HookStdout } from './stdout.ts'

export {
	HOOK_KILL_GRACE_MS,
	HOOK_SLOW_MS,
	hookCommandLine,
	hookProcessEnv,
	isHookFailure,
	runHook,
} from './runner.ts'
export type { HookOutcome, HookRunEntry, HookRunRequest } from './runner.ts'

export {
	HOOK_MAX_RUNS_PER_TURN,
	HOOK_MAX_WAIT_MS_PER_TURN,
	HookBudget,
	createHooksService,
	hookBlockMessage,
	hookContext,
	hookEventsWithHooks,
} from './service.ts'
export type {
	HookContext,
	HookEventResult,
	HookToolInput,
	HooksService,
	HooksServiceInput,
	SessionHookEvent,
	SessionHookInputs,
} from './service.ts'
