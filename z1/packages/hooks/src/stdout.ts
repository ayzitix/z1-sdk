/**
 * The stdout contract: what a hook is allowed to say, and what happens when it
 * says something else.
 *
 * stdout is **parsed only when it starts with `{`** after trimming:
 *
 * - empty → no opinion;
 * - `{…}` that parses into the event's shape → a verdict and/or context;
 * - `{…}` that does not parse → a hook *failure* (`stdout is not valid JSON`);
 * - `{…}` that parses into the wrong shape → a hook failure naming the first
 *   bad path;
 * - anything else → diagnostics, kept for `z1 hooks test` and the turn log and
 *   **never shown to the model**. That is why `set -x` noise cannot land in a
 *   transcript, and why a formatter may print what it likes.
 *
 * `decision` accepts exactly one value per event: `deny` for `PreToolUse` and
 * `UserPromptSubmit`, `block` for `Stop`. There is no `allow` and no `ask` in
 * the schema, so `{"decision":"allow"}` is a *failure* rather than a permission:
 * a hook narrows permissions and can never widen them (§D.3), and the only way
 * to keep that true is for the widening spelling to have no meaning at all.
 *
 * @module @z1/hooks/stdout
 */

import {
	HOOK_MAX_CONTEXT_CHARS,
	HOOK_MAX_CONTEXT_CHARS_PER_CALL,
	HOOK_MAX_DIAGNOSTICS_CHARS,
	HOOK_MAX_REASON_CHARS,
	clipWithMarker,
} from './payload.ts'
import type { HookEvent } from './config.ts'

/** The decision a hook may reach, per event. Nothing else is accepted. */
export type HookDecision = 'deny' | 'block'

/** What one hook's stdout meant. */
export type HookStdout =
	| { readonly kind: 'none'; readonly diagnostics?: string }
	| {
			readonly kind: 'result'
			readonly decision?: HookDecision
			readonly reason?: string
			readonly additionalContext?: string
			readonly diagnostics?: string
	  }
	| { readonly kind: 'failure'; readonly failure: string; readonly diagnostics?: string }

/** The keys each event's object may carry; nothing else is legal. */
const ALLOWED_KEYS: Readonly<Record<HookEvent, readonly string[]>> = {
	PreToolUse: ['decision', 'reason', 'additionalContext'],
	PostToolUse: ['additionalContext'],
	UserPromptSubmit: ['decision', 'reason', 'additionalContext'],
	SessionStart: ['additionalContext'],
	Stop: ['decision', 'reason'],
}

/** The one decision each event understands. */
const DECISIONS: Readonly<Partial<Record<HookEvent, HookDecision>>> = {
	PreToolUse: 'deny',
	UserPromptSubmit: 'deny',
	Stop: 'block',
}

/**
 * Parse one hook's stdout for one event.
 *
 * A failure's text is used verbatim as the reason an `onError: "deny"` hook
 * blocks with, so it reads as a sentence the model can act on rather than a
 * code: `stdout is not valid JSON`, `stdout.decision must be "deny"`.
 */
export function parseHookStdout(event: HookEvent, stdout: string): HookStdout {
	const trimmed = stdout.trim()
	if (trimmed === '') return { kind: 'none' }
	if (!trimmed.startsWith('{')) return withDiagnostics({ kind: 'none' }, stdout)

	let raw: unknown
	try {
		raw = JSON.parse(trimmed) as unknown
	} catch {
		return withDiagnostics({ kind: 'failure', failure: 'stdout is not valid JSON' }, stdout)
	}
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return withDiagnostics(
			{ kind: 'failure', failure: `stdout must be a JSON object, not ${describe(raw)}` },
			stdout,
		)
	}

	const record = raw as Record<string, unknown>
	const allowed = ALLOWED_KEYS[event]
	for (const key of Object.keys(record)) {
		if (allowed.includes(key)) continue
		return withDiagnostics(
			{ kind: 'failure', failure: `stdout.${key} is not a key of a ${event} result` },
			stdout,
		)
	}

	const expected = DECISIONS[event]
	let decision: HookDecision | undefined
	let reason: string | undefined
	let additionalContext: string | undefined

	if (record['decision'] !== undefined) {
		if (expected === undefined) {
			return withDiagnostics(
				{ kind: 'failure', failure: `stdout.decision is not a key of a ${event} result` },
				stdout,
			)
		}
		if (record['decision'] !== expected) {
			return withDiagnostics(
				{ kind: 'failure', failure: `stdout.decision must be "${expected}"` },
				stdout,
			)
		}
		decision = expected
	}

	if (record['reason'] !== undefined) {
		if (typeof record['reason'] !== 'string') {
			return withDiagnostics({ kind: 'failure', failure: 'stdout.reason must be a string' }, stdout)
		}
		reason = clipWithMarker(record['reason'], HOOK_MAX_REASON_CHARS)
	}

	if (record['additionalContext'] !== undefined) {
		if (typeof record['additionalContext'] !== 'string') {
			return withDiagnostics(
				{ kind: 'failure', failure: 'stdout.additionalContext must be a string' },
				stdout,
			)
		}
		additionalContext = clipWithMarker(record['additionalContext'], HOOK_MAX_CONTEXT_CHARS)
	}

	return withDiagnostics(
		{
			kind: 'result',
			...(decision === undefined ? {} : { decision }),
			...(reason === undefined ? {} : { reason }),
			...(additionalContext === undefined ? {} : { additionalContext }),
		},
		stdout,
	)
}

/**
 * Attach the diagnostics tail to a result.
 *
 * Diagnostics ride along; they never become the message. Only a stdout that was
 * *not* a legal object produces a tail, so a well-behaved hook costs nothing.
 */
function withDiagnostics(parsed: HookStdout, stdout: string): HookStdout {
	if (parsed.kind === 'result') return parsed
	if (parsed.kind === 'failure') return parsed
	const trimmed = stdout.trim()
	if (trimmed === '') return parsed
	const tail = tailOf(stdout)
	return tail === '' ? parsed : { ...parsed, diagnostics: tail }
}

/** The last {@link HOOK_MAX_DIAGNOSTICS} characters of a stream, kept verbatim. */
export function tailOf(text: string): string {
	const trimmed = text.trimEnd()
	if (trimmed.length <= HOOK_MAX_DIAGNOSTICS_CHARS) return trimmed
	return trimmed.slice(trimmed.length - HOOK_MAX_DIAGNOSTICS_CHARS)
}

/** One context block, already labelled with the hook that produced it. */
export interface HookContextEntry {
	readonly label: string
	readonly text: string
}

/**
 * Merge context blocks into the one block a result or a prompt section carries.
 *
 * Every block is labelled with its event and index and separated by a blank
 * line, because hook text is untrusted-by-principle data (§E.4): it came from a
 * file, and the file can come from a repository. The whole merge is capped at
 * {@link HOOK_MAX_CONTEXT_CHARS_PER_CALL} so no number of hooks can push the
 * prompt around.
 */
export function formatHookContext(entries: readonly HookContextEntry[]): string {
	const parts: string[] = []
	for (const entry of entries) {
		const text = clipWithMarker(entry.text.trim(), HOOK_MAX_CONTEXT_CHARS)
		if (text === '') continue
		parts.push(`--- hook: ${entry.label} ---\n${text}`)
	}
	const merged = parts.join('\n\n')
	return clipWithMarker(merged, HOOK_MAX_CONTEXT_CHARS_PER_CALL)
}

/** `stdout` is one of these, so a failure line can name what it got instead. */
function describe(value: unknown): string {
	if (value === null) return 'null'
	if (Array.isArray(value)) return 'an array'
	if (typeof value === 'object') return 'an object'
	return typeof value
}
