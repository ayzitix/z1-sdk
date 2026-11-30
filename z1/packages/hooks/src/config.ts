/**
 * `hooks.json`: which commands may run around a turn, and what the file may say.
 *
 * Two files, not merged by name — hooks have no name — `$XDG_CONFIG_HOME/z1/
 * hooks.json` (else `~/.config/z1/hooks.json`, the *user* file) and
 * `<workspace>/hooks.json` (the *workspace* file). Per event the user file's
 * groups run in file order, then the workspace file's; within a group, hooks run
 * in array order. `Z1_HOOKS_FILE` replaces both with one file, the shape
 * `Z1_MCP_FILE` already has. The file is read once per process, like
 * `z1.config.json` and `mcp.json`: a model that writes a `hooks.json`
 * mid-session cannot get a command executed in it.
 *
 * The workspace file can run commands, so it is read only when it is trusted —
 * `Z1_TRUST_CONFIG=1`, or `z1 hooks trust` recorded a sha256 of its canonical
 * JSON **and of the files its commands name** in `~/.config/z1/trust.json`
 * (`./trust.ts`). Untrusted **or changed since it was trusted** it is *skipped*,
 * not refused, and says so in exactly one line: refusing would leave every
 * person who clones a repository unable to run it, and trusting a file a `git
 * pull` rewrote is the attack — whether it rewrote the config or the script the
 * config names.
 *
 * Every refusal is one line, prefixed `hooks: `, naming the file and the
 * position (`PreToolUse[1].hooks[0].command`), because every caller prints it
 * as one line and a repo owner greps for it. A file that fails validation
 * contributes no hooks and adds its line to `warnings`; the other file still
 * loads, and a turn never fails because of a config file.
 *
 * Unknown keys anywhere are refused, a `matcher` on an event that has no tool
 * to match is refused rather than ignored, and `async` outside the three events
 * that have nothing to await is refused: a setting that does nothing is the same
 * bug as a key that is ignored.
 *
 * @module @z1/hooks/config
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

import { MAX_PROCESS_TIMEOUT_MS } from '@z1/node-host'

import { compileHookMatcher } from './matcher.ts'
import { checkHookTrust, hooksTrustPath } from './trust.ts'

/** The only `schemaVersion` this host understands. */
export const HOOKS_CONFIG_SCHEMA_VERSION = 1

/** The five events, in the order a turn meets them. Nothing else is an event. */
export const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
] as const

export type HookEvent = (typeof HOOK_EVENTS)[number]

/** The two events a tool name can select (§A.3). */
export const HOOK_TOOL_EVENTS: readonly HookEvent[] = ['PreToolUse', 'PostToolUse']

/** The events whose verdict can stop something (§B.6). */
export const HOOK_BLOCKING_EVENTS: readonly HookEvent[] = ['PreToolUse', 'UserPromptSubmit']

/** `async` is legal here and nowhere else: nothing is waiting for the result. */
export const HOOK_ASYNC_EVENTS: readonly HookEvent[] = ['PostToolUse', 'SessionStart', 'Stop']

/** A hook's default deadline, and the ceiling the process layer already has. */
export const HOOK_DEFAULT_TIMEOUT_MS = 10_000
export const HOOK_MAX_TIMEOUT_MS = MAX_PROCESS_TIMEOUT_MS

/** The shared stdout+stderr budget, and the range a `defaults` block may set. */
export const HOOK_DEFAULT_MAX_OUTPUT_BYTES = 16_384
export const HOOK_MIN_OUTPUT_BYTES = 1_024
export const HOOK_MAX_OUTPUT_BYTES = 1_048_576

/** `args` is a fixed-size field: 64 entries of 4096 characters. */
export const HOOK_MAX_ARGS = 64
export const HOOK_MAX_ARG_CHARS = 4_096

/** `statusMessage` is a console label, not a paragraph. */
export const HOOK_MAX_STATUS_MESSAGE_CHARS = 80

/** How much of a command line the console shows before it clips it (§F.1). */
export const HOOK_MAX_COMMAND_DISPLAY_CHARS = 60

/** How many tool names a `SessionStart` payload carries (§B.3). */
export const HOOK_MAX_TOOL_NAMES = 200

/** How a hook is started: through a shell line, or as argv (§A.3). */
export type HookKind = 'shell' | 'argv'

/** What a failure means for the two blocking events (§A.3, §B.6). */
export type HookOnError = 'allow' | 'deny'

/** Where a hook's commands were read from, for the one line a person reads. */
export type HooksFileKind = 'file' | 'user' | 'workspace'

/** Why a file's hooks do or do not run (§A.5). */
export type HooksFileTrust = 'trusted' | 'explicit' | 'untrusted' | 'changed' | 'absent'

/** One place a hooks file could come from, and whether it was read. */
export interface HooksConfigFile {
	readonly kind: HooksFileKind
	readonly path: string
	/** False when the file is absent, or was skipped because it is untrusted. */
	readonly read: boolean
	/** The one line that explains a skipped file. */
	readonly note?: string
	readonly trust?: HooksFileTrust
}

/** One hook, flattened out of its matcher group and given its label. */
export interface HookSpec {
	readonly event: HookEvent
	/** 1-based index within its event, across both files (§B.8). */
	readonly index: number
	/** `PreToolUse[1]` — the label every line, reason and context block uses. */
	readonly label: string
	readonly kind: HookKind
	readonly command: string
	readonly args: readonly string[]
	readonly timeoutMs: number
	readonly maxOutputBytes: number
	readonly onError: HookOnError
	readonly async: boolean
	readonly enabled: boolean
	/** Optional label the console prints instead of the command's first 60 characters. */
	readonly statusMessage?: string
	/** The group's regular expression source, absent when every tool matches. */
	readonly matcher?: string
	readonly source: HooksConfigFile
}

/** The defaults one file sets, and the values hooks fall back to. */
export interface HookDefaults {
	readonly timeoutMs: number
	readonly maxOutputBytes: number
	readonly onError: HookOnError
}

export interface HooksConfig {
	/** Every event, in {@link HOOK_EVENTS} order; an event with no hooks is `[]`. */
	readonly hooks: ReadonlyMap<HookEvent, readonly HookSpec[]>
	readonly files: readonly HooksConfigFile[]
	/** One-line notes the caller prints once, e.g. the untrusted-workspace line. */
	readonly warnings: readonly string[]
	readonly workspace: string
	readonly defaults: HookDefaults
	/** How many hooks would run: the disabled ones are not counted. */
	readonly count: number
	/** Set when nothing may fire at all: `Z1_HOOKS=0`, or an inherited `Z1_HOOK_ACTIVE`. */
	readonly disabled?: string
}

/** One refusal, always a single line starting `hooks: `. */
export class HooksConfigError extends Error {
	readonly file: string

	constructor(message: string, options?: { file?: string }) {
		super(message)
		this.name = 'HooksConfigError'
		this.file = options?.file ?? ''
	}
}

export interface LoadHooksConfigOptions {
	/** The workspace; a relative `Z1_HOOKS_FILE` and the workspace file resolve here. */
	workspace: string
	env?: Record<string, string | undefined>
	/** Replaces both files: the whole config, no merge (`Z1_HOOKS_FILE`). */
	file?: string
	/** Trust the workspace file. Defaults to `Z1_TRUST_CONFIG=1`. */
	trustFile?: boolean
	/** The trust store to consult. Defaults to `Z1_TRUST_FILE`, else `~/.config/z1/trust.json`. */
	trustPath?: string
}

/** `$XDG_CONFIG_HOME/z1/hooks.json`, else `~/.config/z1/hooks.json`. */
export function hooksUserConfigPath(env: Record<string, string | undefined> = process.env): string {
	const xdg = env['XDG_CONFIG_HOME']?.trim()
	const base = xdg === undefined || xdg === '' ? resolve(homedir(), '.config') : resolve(xdg)
	return resolve(base, 'z1', 'hooks.json')
}

/** The workspace file, trusted or not. */
export function hooksWorkspaceConfigPath(workspace: string): string {
	return resolve(workspace, 'hooks.json')
}

const DEFAULT_DEFAULTS: HookDefaults = {
	timeoutMs: HOOK_DEFAULT_TIMEOUT_MS,
	maxOutputBytes: HOOK_DEFAULT_MAX_OUTPUT_BYTES,
	onError: 'allow',
}

/** The top-level keys a file may carry. */
const ROOT_KEYS = ['schemaVersion', 'enabled', 'defaults', 'hooks'] as const
/** The keys `defaults` may carry. */
const DEFAULT_KEYS = ['timeoutMs', 'maxOutputBytes', 'onError'] as const
/** The keys a matcher group may carry. */
const GROUP_KEYS = ['matcher', 'hooks'] as const
/** The keys one hook may carry. */
const HOOK_KEYS = [
	'type',
	'command',
	'args',
	'timeoutMs',
	'onError',
	'async',
	'enabled',
	'statusMessage',
] as const

/** A hook as the file wrote it; nothing here has a fallback applied. */
interface ParsedHook {
	readonly kind: HookKind
	readonly command: string
	readonly args: readonly string[]
	readonly timeoutMs?: number
	readonly onError?: HookOnError
	readonly async: boolean
	readonly enabled: boolean
	readonly statusMessage?: string
}

interface ParsedGroup {
	readonly event: HookEvent
	readonly matcher?: string
	readonly hooks: readonly ParsedHook[]
}

/** One file's contribution, before the two files are merged per event. */
interface ParsedSource {
	readonly file: HooksConfigFile
	readonly groups: readonly ParsedGroup[]
	readonly defaults: HookDefaults
}

/**
 * Resolve the config for one process: the user file, then the workspace file if
 * it may run commands, or the one file `Z1_HOOKS_FILE` names.
 */
export function loadHooksConfig(options: LoadHooksConfigOptions): HooksConfig {
	const workspace = resolve(options.workspace)
	const env = options.env ?? process.env
	const trustOverride = options.trustFile ?? envFlag('Z1_TRUST_CONFIG', env)
	const trustPath = options.trustPath ?? hooksTrustPath(env)
	const files: HooksConfigFile[] = []
	const warnings: string[] = []
	const disabled = disabledReason(env)
	if (disabled !== undefined) warnings.push(disabled)

	const explicit = options.file ?? nonEmpty(env['Z1_HOOKS_FILE'])
	if (explicit !== undefined) {
		const path = resolvePath(explicit, workspace)
		const file: HooksConfigFile = { kind: 'file', path, read: existsSync(path), trust: 'explicit' }
		files.push(file)
		const source = readGroups(file, warnings)
		return assemble(workspace, files, warnings, disabled, [source], source.defaults)
	}

	const userPath = hooksUserConfigPath(env)
	const userFile: HooksConfigFile = {
		kind: 'user',
		path: userPath,
		read: existsSync(userPath),
		trust: 'trusted',
	}
	files.push(userFile)
	const user = readGroups(userFile, warnings)

	const workspacePath = hooksWorkspaceConfigPath(workspace)
	const workspaceFile = workspacePlace(workspace, workspacePath, trustOverride, trustPath, warnings)
	files.push(workspaceFile)
	const fromWorkspace = readGroups(workspaceFile, warnings)

	return assemble(workspace, files, warnings, disabled, [user, fromWorkspace], user.defaults)
}

/**
 * The workspace file's place in the list, decided before it is read.
 *
 * Unread is the whole point: an untrusted file is never parsed, and a file whose
 * digest no longer matches is not parsed either — the two skip lines differ
 * because the fix differs (trust it, or decide whether the change is yours).
 */
function workspacePlace(
	workspace: string,
	path: string,
	trustOverride: boolean,
	trustPath: string,
	warnings: string[],
): HooksConfigFile {
	if (!existsSync(path)) return { kind: 'workspace', path, read: false, trust: 'absent' }
	if (trustOverride) return { kind: 'workspace', path, read: true, trust: 'explicit' }

	let document: unknown
	try {
		document = JSON.parse(readFileSync(path, 'utf8')) as unknown
	} catch {
		// A file that no longer parses cannot match a recorded digest, and the
		// person is better served by the line that says so than by a parse
		// message they did not ask for.
		document = undefined
	}
	const state = document === undefined ? 'changed' : checkHookTrust({ workspace, document, trustPath })
	if (state === 'trusted') return { kind: 'workspace', path, read: true, trust: 'trusted' }

	const shown = `./${relativeName(workspace, path)}`
	const note =
		state === 'changed'
			? `hooks: ${shown} changed since it was trusted; run \`z1 hooks trust\` to allow it`
			: `hooks: ${shown} ignored: hooks run commands; run \`z1 hooks trust\` to allow it`
	warnings.push(note)
	return { kind: 'workspace', path, read: false, trust: state, note }
}

/**
 * Merge the files per event and number the hooks.
 *
 * The index is assigned here, over both files, because that is the identity
 * every later line uses (`PreToolUse[1]`): numbering each file separately would
 * make two hooks share one label.
 */
function assemble(
	workspace: string,
	files: readonly HooksConfigFile[],
	warnings: readonly string[],
	disabled: string | undefined,
	sources: readonly ParsedSource[],
	fallback: HookDefaults,
): HooksConfig {
	const merged = new Map<HookEvent, HookSpec[]>()
	let count = 0
	for (const event of HOOK_EVENTS) {
		const specs: HookSpec[] = []
		for (const source of sources) {
			for (const group of source.groups) {
				if (group.event !== event) continue
				for (const hook of group.hooks) {
					const index = specs.length + 1
					const spec: HookSpec = {
						event,
						index,
						label: `${event}[${index}]`,
						kind: hook.kind,
						command: hook.command,
						args: hook.args,
						timeoutMs: hook.timeoutMs ?? source.defaults.timeoutMs,
						maxOutputBytes: source.defaults.maxOutputBytes,
						onError: hook.onError ?? source.defaults.onError,
						async: hook.async,
						enabled: hook.enabled,
						...(hook.statusMessage === undefined ? {} : { statusMessage: hook.statusMessage }),
						...(group.matcher === undefined ? {} : { matcher: group.matcher }),
						source: source.file,
					}
					if (spec.enabled) count += 1
					specs.push(spec)
				}
			}
		}
		merged.set(event, specs)
	}
	return {
		hooks: merged,
		files,
		warnings,
		workspace,
		defaults: fallback,
		count,
		...(disabled === undefined ? {} : { disabled }),
	}
}

/**
 * Read and validate one file. The two failure modes are deliberately different:
 * an unreadable file is a `hooks: ` line and no hooks, never a throw, because a
 * broken `hooks.json` must not cost the person the session.
 */
function readGroups(file: HooksConfigFile, warnings: string[]): ParsedSource {
	if (!file.read) return { file, groups: [], defaults: DEFAULT_DEFAULTS }
	try {
		const parsed = parseHooksDocument(file.path, readFileSync(file.path, 'utf8'))
		return { file, groups: parsed.groups, defaults: parsed.defaults }
	} catch (error) {
		warnings.push(messageOf(error))
		return { file, groups: [], defaults: DEFAULT_DEFAULTS }
	}
}

/**
 * Validate one document and return its groups.
 *
 * Export-free on purpose beyond the signature below: the caller has already
 * decided the file may be read, so this function's only outcome is a list or a
 * single `HooksConfigError`. `z1 hooks trust` calls it directly to refuse a
 * digest for a file that would never load.
 */
export function readHooksDocument(path: string, text: string): {
	readonly groups: readonly ParsedGroup[]
	readonly defaults: HookDefaults
} {
	return parseHooksDocument(path, text)
}

function parseHooksDocument(
	path: string,
	text: string,
): { groups: readonly ParsedGroup[]; defaults: HookDefaults } {
	let raw: unknown
	try {
		raw = JSON.parse(text) as unknown
	} catch (error) {
		throw new HooksConfigError(`hooks: "${path}" is not valid JSON: ${messageOf(error)}`, { file: path })
	}
	if (!isRecord(raw)) throw new HooksConfigError(`hooks: "${path}" must be a JSON object`, { file: path })
	refuseUnknownKeys(path, undefined, raw, ROOT_KEYS)

	const version = raw['schemaVersion']
	if (version !== HOOKS_CONFIG_SCHEMA_VERSION) {
		throw new HooksConfigError(`hooks: "${path}": schemaVersion must be 1`, { file: path })
	}

	const enabled = raw['enabled']
	if (enabled !== undefined && typeof enabled !== 'boolean') {
		throw new HooksConfigError(`hooks: "${path}": enabled must be a boolean`, { file: path })
	}
	const defaults = readDefaults(path, raw['defaults'])

	// `enabled: false` disables that file only; the other file still loads, so
	// a person can turn the workspace hooks off without a trust decision.
	if (enabled === false) return { groups: [], defaults }

	const hooks = raw['hooks']
	if (hooks === undefined) return { groups: [], defaults }
	if (!isRecord(hooks)) {
		throw new HooksConfigError(`hooks: "${path}": hooks must be an object keyed by event`, {
			file: path,
		})
	}

	const groups: ParsedGroup[] = []
	for (const [name, value] of Object.entries(hooks)) {
		if (!isEventName(name)) {
			throw new HooksConfigError(
				`hooks: "${path}": unknown event "${name}"; expected ${HOOK_EVENTS.join(', ')}`,
				{ file: path },
			)
		}
		groups.push(...readEventGroups(path, name, value))
	}
	return { groups, defaults }
}

function readDefaults(path: string, value: unknown): HookDefaults {
	if (value === undefined) return DEFAULT_DEFAULTS
	if (!isRecord(value)) {
		throw new HooksConfigError(`hooks: "${path}": defaults must be an object`, { file: path })
	}
	refuseUnknownKeys(path, 'defaults', value, DEFAULT_KEYS)

	const timeoutMs =
		value['timeoutMs'] === undefined
			? DEFAULT_DEFAULTS.timeoutMs
			: readInteger(path, 'defaults.timeoutMs', value['timeoutMs'], 1, HOOK_MAX_TIMEOUT_MS)
	const maxOutputBytes =
		value['maxOutputBytes'] === undefined
			? DEFAULT_DEFAULTS.maxOutputBytes
			: readInteger(
					path,
					'defaults.maxOutputBytes',
					value['maxOutputBytes'],
					HOOK_MIN_OUTPUT_BYTES,
					HOOK_MAX_OUTPUT_BYTES,
				)
	const onError = value['onError'] === undefined ? DEFAULT_DEFAULTS.onError : readOnError(path, 'defaults.onError', value['onError'])
	return { timeoutMs, maxOutputBytes, onError }
}

function readEventGroups(path: string, event: HookEvent, value: unknown): readonly ParsedGroup[] {
	if (!Array.isArray(value)) {
		throw new HooksConfigError(`hooks: "${path}": ${event} must be an array of matcher groups`, {
			file: path,
		})
	}
	const groups: ParsedGroup[] = []
	for (let position = 0; position < value.length; position += 1) {
		const label = `${event}[${String(position + 1)}]`
		const group = value[position]
		if (!isRecord(group)) {
			throw new HooksConfigError(`hooks: "${path}": ${label} must be an object with a hooks array`, {
				file: path,
			})
		}
		refuseUnknownKeys(path, label, group, GROUP_KEYS)

		const matcher = group['matcher']
		if (matcher !== undefined) {
			if (typeof matcher !== 'string') {
				throw new HooksConfigError(`hooks: "${path}": ${label}.matcher must be a string`, {
					file: path,
				})
			}
			if (!HOOK_TOOL_EVENTS.includes(event)) {
				throw new HooksConfigError(
					`hooks: "${path}": ${label}.matcher is only valid for PreToolUse and PostToolUse`,
					{ file: path },
				)
			}
			try {
				compileHookMatcher(matcher)
			} catch (error) {
				throw new HooksConfigError(
					`hooks: "${path}": ${label}.matcher is not a valid regular expression: ${regexReason(error)}`,
					{ file: path },
				)
			}
		}

		const hooks = group['hooks']
		if (!Array.isArray(hooks)) {
			throw new HooksConfigError(`hooks: "${path}": ${label}.hooks must be an array`, { file: path })
		}
		const parsed: ParsedHook[] = []
		for (let index = 0; index < hooks.length; index += 1) {
			parsed.push(readHook(path, `${label}.hooks[${String(index)}]`, event, hooks[index]))
		}
		groups.push({
			event,
			...(matcher === undefined ? {} : { matcher: matcher as string }),
			hooks: parsed,
		})
	}
	return groups
}

function readHook(path: string, label: string, event: HookEvent, value: unknown): ParsedHook {
	if (!isRecord(value)) {
		throw new HooksConfigError(`hooks: "${path}": ${label} must be an object`, { file: path })
	}
	refuseUnknownKeys(path, label, value, HOOK_KEYS)

	const type = value['type']
	if (type !== undefined && type !== 'shell' && type !== 'argv') {
		throw new HooksConfigError(`hooks: "${path}": ${label}.type must be "shell" or "argv"`, {
			file: path,
		})
	}
	const kind: HookKind = type === 'argv' ? 'argv' : 'shell'

	const command = value['command']
	if (typeof command !== 'string' || command.trim() === '') {
		throw new HooksConfigError(
			`hooks: "${path}": ${label}.command must be a non-empty string`,
			{ file: path },
		)
	}

	const args = readArgs(path, label, value['args'], kind)

	const timeoutMs =
		value['timeoutMs'] === undefined
			? undefined
			: readInteger(path, `${label}.timeoutMs`, value['timeoutMs'], 1, HOOK_MAX_TIMEOUT_MS)
	const onError = value['onError'] === undefined ? undefined : readOnError(path, `${label}.onError`, value['onError'])

	const async = value['async']
	if (async !== undefined && typeof async !== 'boolean') {
		throw new HooksConfigError(`hooks: "${path}": ${label}.async must be a boolean`, { file: path })
	}
	if (async === true && !HOOK_ASYNC_EVENTS.includes(event)) {
		throw new HooksConfigError(
			`hooks: "${path}": ${label}.async is not allowed: a verdict must be known before the call`,
			{ file: path },
		)
	}
	const enabled = value['enabled']
	if (enabled !== undefined && typeof enabled !== 'boolean') {
		throw new HooksConfigError(`hooks: "${path}": ${label}.enabled must be a boolean`, { file: path })
	}

	const statusMessage = value['statusMessage']
	if (statusMessage !== undefined) {
		if (typeof statusMessage !== 'string' || statusMessage.length > HOOK_MAX_STATUS_MESSAGE_CHARS) {
			throw new HooksConfigError(
				`hooks: "${path}": ${label}.statusMessage must be a string of at most ${String(HOOK_MAX_STATUS_MESSAGE_CHARS)} characters`,
				{ file: path },
			)
		}
	}

	return {
		kind,
		command,
		args,
		async: async === true,
		enabled: enabled !== false,
		...(timeoutMs === undefined ? {} : { timeoutMs }),
		...(onError === undefined ? {} : { onError }),
		...(statusMessage === undefined ? {} : { statusMessage }),
	}
}

/**
 * `args` belongs to `"type": "argv"` only, and is legal-but-empty there.
 *
 * A shell line with `args` would be a field the shell never receives, which is
 * exactly the kind of setting this file refuses rather than ignores.
 */
function readArgs(path: string, label: string, value: unknown, kind: HookKind): readonly string[] {
	if (value === undefined) {
		if (kind === 'argv') {
			throw new HooksConfigError(`hooks: "${path}": ${label}.args is required for "type": "argv"`, {
				file: path,
			})
		}
		return []
	}
	if (kind !== 'argv') {
		throw new HooksConfigError(
			`hooks: "${path}": ${label}.args is only valid for "type": "argv"`,
			{ file: path },
		)
	}
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
		throw new HooksConfigError(`hooks: "${path}": ${label}.args must be an array of strings`, {
			file: path,
		})
	}
	if (value.length > HOOK_MAX_ARGS) {
		throw new HooksConfigError(
			`hooks: "${path}": ${label}.args must have at most ${String(HOOK_MAX_ARGS)} entries`,
			{ file: path },
		)
	}
	const args = value as string[]
	for (const entry of args) {
		if (entry.length > HOOK_MAX_ARG_CHARS) {
			throw new HooksConfigError(
				`hooks: "${path}": ${label}.args entries must be at most ${String(HOOK_MAX_ARG_CHARS)} characters`,
				{ file: path },
			)
		}
	}
	return [...args]
}

function readInteger(
	path: string,
	label: string,
	value: unknown,
	minimum: number,
	maximum: number,
): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
		throw new HooksConfigError(
			`hooks: "${path}": ${label} must be an integer between ${String(minimum)} and ${String(maximum)}`,
			{ file: path },
		)
	}
	return value
}

function readOnError(path: string, label: string, value: unknown): HookOnError {
	if (value !== 'allow' && value !== 'deny') {
		throw new HooksConfigError(`hooks: "${path}": ${label} must be "allow" or "deny"`, { file: path })
	}
	return value
}

function refuseUnknownKeys(
	path: string,
	label: string | undefined,
	value: Record<string, unknown>,
	expected: readonly string[],
): void {
	for (const key of Object.keys(value)) {
		if (expected.includes(key)) continue
		const where = label === undefined ? `hooks: "${path}"` : `hooks: "${path}": ${label}`
		throw new HooksConfigError(
			`${where} has unknown key "${key}"; expected ${expected.join(', ')}`,
			{ file: path },
		)
	}
}

function isEventName(value: string): value is HookEvent {
	return (HOOK_EVENTS as readonly string[]).includes(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: string | undefined): string | undefined {
	return value === undefined || value.trim() === '' ? undefined : value.trim()
}

/**
 * The reason half of a `RegExp` constructor error.
 *
 * V8 quotes the whole expression and then the reason
 * (`Invalid regular expression: /^(?:($/: Unterminated group`); the line a
 * person reads wants the last part, because the expression is already on it.
 */
function regexReason(error: unknown): string {
	const message = messageOf(error)
	const marker = message.lastIndexOf(': ')
	return marker === -1 ? message : message.slice(marker + 2)
}

function messageOf(error: unknown): string {
	if (error instanceof Error) return error.message
	return String(error)
}

/**
 * Why nothing may fire, or `undefined` when hooks are live.
 *
 * `Z1_HOOK_ACTIVE` is the recursion guard (§B.8): a hook that runs `z1` must not
 * have that process fire hooks of its own, or one config turns into a fork
 * bomb. It is checked on the *host's* environment, so an inherited value is as
 * good as one a hook set.
 */
function disabledReason(env: Record<string, string | undefined>): string | undefined {
	const off = env['Z1_HOOKS']?.trim().toLowerCase()
	if (off === '0' || off === 'false') return 'hooks · not running: Z1_HOOKS=0'
	if (nonEmpty(env['Z1_HOOK_ACTIVE']) !== undefined) {
		return 'hooks · not running: Z1_HOOK_ACTIVE is set (a hook started this process)'
	}
	return undefined
}

/** `~/x` expands; everything relative joins the workspace; absolute is as given. */
export function resolvePath(value: string, workspace: string): string {
	if (value === '~') return resolve(homedir())
	if (value.startsWith('~/') || value.startsWith('~\\')) return resolve(homedir(), value.slice(2))
	return isAbsolute(value) ? resolve(value) : resolve(workspace, value)
}

/** `hooks.json` for `<workspace>/hooks.json`, for the one line a person reads. */
export function relativeName(workspace: string, path: string): string {
	const prefix = workspace.endsWith('\\') || workspace.endsWith('/') ? workspace : `${workspace}/`
	const normalised = path.replaceAll('\\', '/')
	const base = prefix.replaceAll('\\', '/')
	return normalised.startsWith(base) ? normalised.slice(base.length) : normalised
}

/** `1`/`true` mean trusted; anything else means the directory is not. */
function envFlag(name: string, env: Record<string, string | undefined>): boolean {
	const raw = env[name]?.trim().toLowerCase()
	return raw === '1' || raw === 'true'
}
