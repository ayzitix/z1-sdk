/**
 * The diagnostic pipeline, one pure function per step (§E.1), so a test can
 * assert a step on its own and one golden string can pin the whole chain.
 *
 * ```
 * Diagnostic[] (worker)
 *   → filter    range sanity
 *   → dedupe    severity|line|col|code|normalized message
 *   → sort      severity, line, col, code, message
 *   → diff      against the run baseline (append path only): new / unchanged / fixed
 *   → cap       20 lines and 1 000 chars (append), max lines / 200 / 8 KiB (tool)
 *   → render    header + one line per diagnostic + optional footer
 * ```
 *
 * Three rules are not negotiable, because a model reads the output as fact:
 *
 * 1. **One diagnostic is one line.** Newlines, tabs and control characters
 *    collapse to spaces before anything is measured, so a message can never
 *    become a second line or a forged header (§E.3).
 * 2. **A line is never cut by the cap.** The renderer stops *before* the line
 *    that would cross either bound and says how many are left, so nothing is
 *    silently dropped (§E.4).
 * 3. **The order is total.** severity rank, then line, then column, then code,
 *    then message in code-unit order, so equal inputs render equal bytes and the
 *    first line of a block is always the most severe, topmost problem.
 *
 * @module @z1/lsp/render
 */

import type { Diagnostic, Severity } from './types.js'

/** Most diagnostic lines the append path ever writes (§B.4 rule 5). */
export const APPEND_MAX_LINES = 20

/** The whole appended block, header and footer included. */
export const APPEND_MAX_CHARS = 1_000

/** One message in an appended block: 200 characters, ellipsis included. */
export const APPEND_MESSAGE_CHARS = 200

/** The tool's hard line cap (`max` may ask for less, never more). */
export const TOOL_MAX_LINES = 200

/** The tool's default `max`. */
export const TOOL_DEFAULT_MAX = 50

/** The tool's whole answer. */
export const TOOL_MAX_CHARS = 8 * 1024

/** One message in the tool's answer. */
export const TOOL_MESSAGE_CHARS = 300

/** One glyph per severity, so a severity is readable at a glance (§E.3). */
export const SEVERITY_GLYPHS: Readonly<Record<Severity, string>> = {
	error: '✖',
	warning: '⚠',
	suggestion: 'ⓘ',
	info: '·',
}

/** Sort rank, most severe first. */
export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
	error: 0,
	warning: 1,
	suggestion: 2,
	info: 3,
}

/** The one plural rule z1 uses everywhere (`1 replacement` / `2 replacements`). */
export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : pluralForm}`
}

/**
 * A number a person counts at a glance: `1 400 233` bytes.
 *
 * Grouped with spaces, not commas, because the same sentence carries a message
 * that TypeScript may fill with commas.
 */
export function groupDigits(value: number): string {
	return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
}

const ANSI = /\u001b\[[0-9;]*m/g
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g
const SPACES = /\s+/g

/**
 * One diagnostic message as one line, clipped at `cap` characters (ellipsis
 * included).
 *
 * ANSI escapes are removed rather than shown: a compiler occasionally quotes a
 * coloured string, and an escape sequence in a transcript is noise, not
 * information. Nothing else is rewritten — the words are the compiler's own.
 */
export function normalizeMessage(message: string, cap: number = APPEND_MESSAGE_CHARS): string {
	const flat = message.replace(ANSI, '').replace(CONTROL, ' ').replace(SPACES, ' ').trim()
	if (flat.length <= cap) return flat
	return `${flat.slice(0, Math.max(0, cap - 1)).trimEnd()}…`
}

/**
 * The identity of one diagnostic: severity, position, code and the message.
 *
 * The message is normalized at the **append** cap, always, even when the tool
 * renders at 300: a baseline key and a fresh key must be computed the same way
 * or an unchanged set would read as "everything fixed, everything new".
 */
export function diagnosticKey(diagnostic: Diagnostic): string {
	return [
		diagnostic.severity,
		String(diagnostic.line),
		String(diagnostic.col),
		diagnostic.code,
		normalizeMessage(diagnostic.message, APPEND_MESSAGE_CHARS),
	].join('|')
}

/** The total order of §E.2. */
export function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
	const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
	if (bySeverity !== 0) return bySeverity
	if (a.line !== b.line) return a.line - b.line
	if (a.col !== b.col) return a.col - b.col
	if (a.code !== b.code) return a.code < b.code ? -1 : 1
	if (a.message !== b.message) return a.message < b.message ? -1 : 1
	return 0
}

/**
 * Filter, dedupe, sort — the start of the pipeline.
 *
 * "Range sanity" means a position the transcript could not point at: a line or
 * column below 1, or a value that is not a finite number. The worker already
 * clamps to 1-based; this is the guard that makes the renderer safe for a second
 * engine, which is the whole reason the seam exists.
 */
export function prepareDiagnostics(
	diagnostics: readonly Diagnostic[],
): readonly Diagnostic[] {
	const seen = new Set<string>()
	const kept: Diagnostic[] = []
	for (const diagnostic of diagnostics) {
		if (!Number.isFinite(diagnostic.line) || !Number.isFinite(diagnostic.col)) continue
		if (diagnostic.line < 1 || diagnostic.col < 1) continue
		const key = diagnosticKey(diagnostic)
		if (seen.has(key)) continue
		seen.add(key)
		kept.push(diagnostic)
	}
	return kept.sort(compareDiagnostics)
}

/** Keep only the severities a caller asked for; `all` keeps everything. */
export function filterSeverity(
	diagnostics: readonly Diagnostic[],
	severity: 'all' | 'error',
): readonly Diagnostic[] {
	return severity === 'all' ? diagnostics : diagnostics.filter((d) => d.severity === 'error')
}

/** The key set a baseline stores. */
export function keysOf(diagnostics: readonly Diagnostic[]): readonly string[] {
	return diagnostics.map(diagnosticKey)
}

/** What moved since the model last saw this file. */
export interface BaselineDiff {
	/** Diagnostics that were not in the baseline, already in render order. */
	readonly fresh: readonly Diagnostic[]
	/** How many of the baseline's diagnostics are gone. */
	readonly fixed: number
}

/** Diff a prepared list against a baseline key set (§E.1's `diff` step). */
export function diffAgainstBaseline(
	current: readonly Diagnostic[],
	baseline: ReadonlySet<string>,
): BaselineDiff {
	const present = new Set<string>(current.map(diagnosticKey))
	let fixed = 0
	for (const key of baseline) if (!present.has(key)) fixed += 1
	const fresh = current.filter((diagnostic) => !baseline.has(diagnosticKey(diagnostic)))
	return { fresh, fixed }
}

/**
 * `3 errors, 1 warning`: every non-zero severity, most severe first.
 *
 * TypeScript reports almost everything as an error, so the single-severity form
 * dominates in practice; the long form exists for a second engine that emits
 * warnings, and the glyph exists for the same reason (§E.3).
 */
export function countsPhrase(diagnostics: readonly Diagnostic[]): string {
	const counts = new Map<Severity, number>()
	for (const diagnostic of diagnostics) {
		counts.set(diagnostic.severity, (counts.get(diagnostic.severity) ?? 0) + 1)
	}
	const order: readonly Severity[] = ['error', 'warning', 'suggestion', 'info']
	const parts: string[] = []
	for (const severity of order) {
		const count = counts.get(severity)
		if (count === undefined || count === 0) continue
		parts.push(plural(count, severity))
	}
	return parts.join(', ')
}

/** One diagnostic as one line: `✖ 12:5 TS2322 Type 'string' is not …`. */
export function diagnosticLine(
	diagnostic: Diagnostic,
	messageCap: number = APPEND_MESSAGE_CHARS,
): string {
	const message = normalizeMessage(diagnostic.message, messageCap)
	const code = diagnostic.code.length > 0 ? `${diagnostic.code} ` : ''
	const position = `${String(diagnostic.line)}:${String(diagnostic.col)}`
	return `${SEVERITY_GLYPHS[diagnostic.severity]} ${position} ${code}${message}`.trimEnd()
}

/** Everything {@link renderCappedList} needs. */
export interface CappedListInput {
	readonly header: string
	/** The diagnostics to list, in render order; the header already counts them. */
	readonly list: readonly Diagnostic[]
	readonly maxLines: number
	readonly maxChars: number
	readonly messageCap: number
	/** The line that says how many were not shown. */
	readonly footer: (hidden: number) => string
}

/**
 * Header, the lines that fit, and a footer when something did not.
 *
 * The fit is computed against the footer's own length, so a block that would
 * have been one character over the cap loses a whole line and gains an honest
 * count instead of a truncated diagnostic (§E.4).
 */
export function renderCappedList(input: CappedListInput): string {
	const lines = input.list.map((diagnostic) => diagnosticLine(diagnostic, input.messageCap))
	const kept: string[] = []
	let used = input.header.length
	for (const line of lines) {
		if (kept.length >= input.maxLines) break
		const hiddenNext = lines.length - (kept.length + 1)
		const reserve = hiddenNext > 0 ? input.footer(hiddenNext).length + 1 : 0
		const cost = 1 + line.length
		if (used + cost + reserve > input.maxChars) break
		kept.push(line)
		used += cost
	}
	const hidden = lines.length - kept.length
	const out = [input.header, ...kept]
	if (hidden > 0) out.push(input.footer(hidden))
	return out.join('\n')
}

/** What one append rendered, and the baseline the next edit diffs against. */
export interface AppendBlock {
	/** Starts with a header line; no trailing newline (§B.4 rule 6). */
	readonly text: string
	/** The keys to store as this file's baseline. */
	readonly keys: readonly string[]
}

/** Input of {@link renderAppendBlock}. */
export interface AppendBlockInput {
	/** The workspace-relative path the module printed. */
	readonly shown: string
	/** Prepared diagnostics; `[]` when the file is clean. */
	readonly diagnostics: readonly Diagnostic[]
	/** The keys the model last saw, or `undefined` when it has not looked. */
	readonly baseline: ReadonlySet<string> | undefined
}

/**
 * The four block shapes of §B.5, or `undefined` for "say nothing".
 *
 * `undefined` is the important answer: a clean edit and a file whose diagnostics
 * are `no-project` both produce **no bytes**, because silence is what makes the
 * feature invisible until it has something true to say (§B.4 rule 4).
 */
export function renderAppendBlock(input: AppendBlockInput): AppendBlock | undefined {
	const { shown, diagnostics, baseline } = input
	const total = diagnostics.length
	const keys = keysOf(diagnostics)

	const footer = (hidden: number): string =>
		`(+${String(hidden)} more — lsp.diagnostics {"file":"${shown}"})`
	const render = (header: string, list: readonly Diagnostic[]): string =>
		renderCappedList({
			header,
			list,
			maxLines: APPEND_MAX_LINES,
			maxChars: APPEND_MAX_CHARS,
			messageCap: APPEND_MESSAGE_CHARS,
			footer,
		})

	if (baseline === undefined) {
		if (total === 0) return undefined
		const header = `diagnostics: ${String(total)} in ${shown} (${countsPhrase(diagnostics)})`
		return { text: render(header, diagnostics), keys }
	}

	const { fresh, fixed } = diffAgainstBaseline(diagnostics, baseline)
	if (fresh.length === 0) {
		if (fixed === 0) {
			if (total === 0) return undefined
			return { text: `diagnostics: ${String(total)} in ${shown} — unchanged`, keys }
		}
		return { text: `diagnostics: 0 new in ${shown} (${String(fixed)} fixed)`, keys }
	}
	const header = `diagnostics: ${String(fresh.length)} new in ${shown} (${String(total)} total)`
	return { text: render(header, fresh), keys }
}

/** Input of {@link renderToolAnswer}. */
export interface ToolAnswerInput {
	readonly shown: string
	/** Prepared diagnostics, already filtered by `severity`. */
	readonly diagnostics: readonly Diagnostic[]
	readonly durationMs: number
	/** The caller's `max`: 1–200, default 50. */
	readonly max: number
}

/**
 * The `lsp.diagnostics` answer of §C.2: a header with the counts and the
 * duration, then one line per problem, then a footer when `max` hid some.
 *
 * The duration is in the answer on purpose: it is how a person reading over the
 * model's shoulder knows the check was real, and how a model knows that a 6 000
 * ms answer was slow.
 */
export function renderToolAnswer(input: ToolAnswerInput): string {
	const { shown, diagnostics, durationMs, max } = input
	const total = diagnostics.length
	const suffix = `· ${String(Math.max(0, Math.round(durationMs)))} ms`
	if (total === 0) return `lsp.diagnostics: ${shown} — no problems ${suffix}`
	const header = `lsp.diagnostics: ${shown} — ${plural(total, 'problem')} (${countsPhrase(diagnostics)}) ${suffix}`
	return renderCappedList({
		header,
		list: diagnostics,
		maxLines: Math.min(max, TOOL_MAX_LINES),
		maxChars: TOOL_MAX_CHARS,
		messageCap: TOOL_MESSAGE_CHARS,
		footer: (hidden) => `(+${String(hidden)} more — raise max to see them)`,
	})
}
