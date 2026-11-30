/**
 * What a hook reads on its stdin, and every cap that applies before the text can
 * reach the model.
 *
 * One line of JSON, compact, trailing `\n`: nine base fields every event
 * carries, plus exactly the keys its event documents and nothing else — no
 * second object, no environment dump, no transcript file. There is no
 * environment in the payload because the child's environment is an allowlist,
 * and adding a copy here would be the same secret twice.
 *
 * The caps are enforced here, at the one place a payload is built, because a
 * cap applied by a reader is a cap a hook author cannot see: `toolResponse` is
 * capped at 8 000 characters (a formatter needs `toolInput`, not the result of
 * a 5 MiB `read`), `lastAssistantMessage` at 4 000, `prompt` not at all — those
 * are the person's own words. A clipped string ends with the
 * `… (N more characters)` marker `z1-tools` already uses for a clipped error,
 * so what was dropped is a number rather than a mystery.
 *
 * `Z1_HOOK_FILE` is the one convenience no reference implementation has: a
 * shell hook cannot parse `toolInput` without `jq`, and
 * `prettier --write "$Z1_HOOK_FILE"` needs no parser at all. It is present only
 * for a `PostToolUse` of a writer tool that succeeded and named exactly one path
 * inside the workspace, and absent — never stale — otherwise.
 *
 * @module @z1/hooks/payload
 */

import { isAbsolute, resolve, sep } from 'node:path'

import type { Json } from '@z1/node'

import { HOOK_MAX_TOOL_NAMES, type HookEvent } from './config.ts'

/** The payload version, bumped only for a breaking change to this document. */
export const HOOK_PAYLOAD_SCHEMA_VERSION = 1

/** `reason` is clipped here; a block line longer than this is not more useful. */
export const HOOK_MAX_REASON_CHARS = 4_000

/** What one hook may inject into one call, and what all hooks of a call may. */
export const HOOK_MAX_CONTEXT_CHARS = 2_000
export const HOOK_MAX_CONTEXT_CHARS_PER_CALL = 4_000

/** How much of a tool result a hook sees, and of the last assistant message. */
export const HOOK_MAX_RESPONSE_CHARS = 8_000
export const HOOK_MAX_MESSAGE_CHARS = 4_000

/** How much non-JSON stdout and stderr a failure or `z1 hooks test` keeps. */
export const HOOK_MAX_DIAGNOSTICS_CHARS = 2_000

/** `SessionStart` says which kind of start it was (§B.1). */
export type SessionStartSource = 'startup' | 'new' | 'clear' | 'resume'

/** The facts every payload carries, and the only place they are assembled. */
export interface HookPayloadContext {
	/** The journal run, `run_…`; `""` for a synthetic `z1 hooks test` payload. */
	readonly runId: string
	/** The console session id; `""` when there is none. */
	readonly sessionId: string
	/** Absolute workspace. One field, not `cwd` plus `workspace`. */
	readonly cwd: string
	/** The run's prompt role. */
	readonly role: string
	/** The run's `AutonomyPolicy.mode`. */
	readonly mode: string
	/** 1-based turn index in the session; `0` when the run has no session. */
	readonly turn: number
}

/** One event's payload, ready to encode. */
export type HookPayload = Record<string, Json>

/** The nine fields every event carries (§B.2). */
export function hookBasePayload(
	event: HookEvent,
	context: HookPayloadContext,
	timestamp: string = new Date().toISOString(),
): HookPayload {
	return {
		schemaVersion: HOOK_PAYLOAD_SCHEMA_VERSION,
		hookEventName: event,
		sessionId: context.sessionId,
		runId: context.runId,
		cwd: context.cwd,
		timestamp,
		role: context.role,
		mode: context.mode,
		turn: context.turn,
	}
}

/** `PreToolUse`: the call about to happen, verbatim. */
export function preToolPayload(
	base: HookPayload,
	input: { readonly toolName: string; readonly toolCallId: string; readonly toolInput: Json },
): HookPayload {
	return {
		...base,
		toolName: input.toolName,
		toolCallId: input.toolCallId,
		toolInput: input.toolInput,
	}
}

/**
 * `PostToolUse`: the call, what it answered, and how long it took.
 *
 * `toolResponse` is always a string — a string result verbatim, anything else
 * `JSON.stringify` — because a hook that has to branch on the result's shape
 * before it can log it is a hook nobody writes.
 */
export function postToolPayload(
	base: HookPayload,
	input: {
		readonly toolName: string
		readonly toolCallId: string
		readonly toolInput: Json
		readonly response: Json
		readonly isError: boolean
		readonly durationMs: number
	},
): HookPayload {
	const text = responseFor(input.response)
	return {
		...base,
		toolName: input.toolName,
		toolCallId: input.toolCallId,
		toolInput: input.toolInput,
		toolResponse: text.value,
		toolResponseChars: text.chars,
		toolResponseTruncated: text.truncated,
		isError: input.isError,
		durationMs: input.durationMs,
	}
}

/** `UserPromptSubmit`: the person's words, uncapped, and their length. */
export function userPromptPayload(base: HookPayload, prompt: string): HookPayload {
	return { ...base, prompt, promptChars: prompt.length }
}

/** `SessionStart`: how the session began, the model, and the names it may call. */
export function sessionStartPayload(
	base: HookPayload,
	input: {
		readonly source: SessionStartSource
		readonly model?: string
		readonly tools: readonly string[]
	},
): HookPayload {
	const listed = input.tools.slice(0, HOOK_MAX_TOOL_NAMES)
	return {
		...base,
		source: input.source,
		model: input.model ?? '',
		tools: [...listed],
		toolsTruncated: input.tools.length > listed.length,
	}
}

/** `Stop`: the answer that is ready, and whether this is the one continuation. */
export function stopPayload(
	base: HookPayload,
	input: {
		readonly stopHookActive: boolean
		readonly toolCallCount: number
		readonly lastAssistantMessage: string
	},
): HookPayload {
	const message = clipWithMarker(input.lastAssistantMessage, HOOK_MAX_MESSAGE_CHARS)
	return {
		...base,
		stopHookActive: input.stopHookActive,
		toolCallCount: input.toolCallCount,
		lastAssistantMessage: message,
		lastAssistantMessageChars: input.lastAssistantMessage.length,
	}
}

/** One line of compact JSON with its trailing newline (`ref:` ZCode's stdin shape). */
export function encodeHookPayload(payload: HookPayload): string {
	return `${JSON.stringify(payload)}\n`
}

/** The string a `toolResponse` carries, and the length the payload reports. */
export function responseFor(value: Json): {
	readonly value: string
	readonly chars: number
	readonly truncated: boolean
} {
	const full = toolResponseText(value)
	const truncated = full.length > HOOK_MAX_RESPONSE_CHARS
	return { value: clipWithMarker(full, HOOK_MAX_RESPONSE_CHARS), chars: full.length, truncated }
}

/** A string result verbatim; anything else `JSON.stringify`. Never `undefined`. */
export function toolResponseText(value: Json): string {
	if (typeof value === 'string') return value
	const encoded = JSON.stringify(value)
	return encoded === undefined ? 'null' : encoded
}

/** Clip `value` to `cap` characters, saying how many were dropped. */
export function clipWithMarker(value: string, cap: number): string {
	if (value.length <= cap) return value
	return `${value.slice(0, cap)}… (${String(value.length - cap)} more characters)`
}

/**
 * The shipped tools that write, and are the only ones `Z1_HOOK_FILE` is set for.
 *
 * A name outside this list never gets the variable, because a formatter pointed
 * at a file the tool did not write is a formatter the person did not mean to
 * run. The list is the writer half of what `z1-tools` exposes; a new writer
 * belongs here, and the alternative — "any tool whose args have a `path`" —
 * would hand a formatter the file a `read` just returned.
 */
export const HOOK_MUTATING_TOOLS: readonly string[] = ['write', 'edit', 'apply_patch', 'mkdir', 'move']

/** The argument names a mutating tool may use for the one file it touched. */
export const HOOK_PATH_ARGUMENT_KEYS: readonly string[] = ['path', 'file', 'file_path', 'target']

/**
 * `Z1_HOOK_FILE`: the file a successful `PostToolUse` refers to.
 *
 * Exactly one path argument, absolute inside the workspace. Any ambiguity
 * (two paths, a value that is not a string, a path outside, a failed call) is
 * `undefined` rather than a guess: a stale value is worse than no value, because
 * the hook cannot tell it is stale.
 */
export function hookFilePath(toolName: string, args: Json, workspace: string): string | undefined {
	if (!HOOK_MUTATING_TOOLS.includes(toolName)) return undefined
	if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
	const record = args as Record<string, Json>
	const named = HOOK_PATH_ARGUMENT_KEYS.filter((key) => {
		const value = record[key]
		return typeof value === 'string' && value.trim() !== ''
	})
	if (named.length !== 1) return undefined
	const raw = record[named[0] as string]
	if (typeof raw !== 'string') return undefined
	const absolute = isAbsolute(raw) ? resolve(raw) : resolve(workspace, raw)
	return insideWorkspace(workspace, absolute) ? absolute : undefined
}

/** True when `path` is the workspace or sits under it. */
export function insideWorkspace(workspace: string, path: string): boolean {
	const root = resolve(workspace)
	const target = resolve(path)
	if (target === root) return true
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`
	return target.startsWith(prefix)
}
