/**
 * Every sentence this package says, in one place, because each one is a
 * contract rather than copy (§C.4, §C.5, §D.4).
 *
 * There are three audiences and they must not be confused:
 *
 * - **The model**, through `lsp.diagnostics`: a one-line answer that names what
 *   happened and what to do next. These never throw for "no checker" — a broken
 *   checker is not a broken tool call — and the only throws here are *argument*
 *   errors, in `z1-tools`' voice (`lsp.diagnostics.file must be a string`).
 * - **The model**, once per run, through an appended edit block: one sentence
 *   when diagnostics stop working, so a persistent crash costs a transcript one
 *   line rather than one line per edit (§D.4).
 * - **The person**, once per session, through `serviceLog('warn', …)` and the
 *   `z1: [warn] …` line the console already prints (§D.5).
 *
 * The wording lives here so the tests import it instead of copying it: a test
 * that spells a sentence twice is a test that passes after the sentence changed.
 *
 * @module @z1/lsp/errors
 */

import { basename, relative, resolve, sep } from 'node:path'

import { groupDigits } from './render.js'
import type { CompilerRefusal, UnavailableDetail } from './types.js'

/** The tool's public name; every answer below starts with it. */
export const TOOL = 'lsp.diagnostics'

/** The path spelling every sentence uses: workspace-relative, POSIX separators. */
export function shownPath(workspace: string, path: string): string {
	const base = resolve(workspace)
	const absolute = resolve(path)
	const inside = absolute === base || absolute.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
	if (!inside) return absolute.replaceAll('\\', '/')
	return relative(base, absolute).replaceAll('\\', '/') || '.'
}

// --- argument errors (throw) ----------------------------------------------

/** `file` was missing or not a string. */
export function badFile(): string {
	return `${TOOL}.file must be a string`
}

/** `max` was outside 1–200 or not an integer. */
export function badMax(): string {
	return `${TOOL}.max must be an integer between 1 and 200`
}

/** `severity` was neither `all` nor `error`. */
export function badSeverity(): string {
	return `${TOOL}.severity must be "all" or "error"`
}

/** The path resolved outside the workspace. */
export function outsideWorkspace(raw: string): string {
	return `${TOOL}: "${raw}" is outside the workspace`
}

/** The path is inside z1's own session store. */
export function sessionStore(shown: string): string {
	return `${TOOL}: "${shown}" is z1's own session store; transcripts are managed with /sessions, not file tools`
}

/** The file could not be read at all. `code` is `ENOENT`, `EACCES`, `EISDIR`. */
export function cannotRead(shown: string, code: string): string {
	return `${TOOL}: cannot read "${shown}": ${code}`
}

/** The path exists and is a directory, a socket, a device. */
export function notRegularFile(shown: string): string {
	return `${TOOL}: "${shown}" is not a regular file`
}

/** A NUL or U+FFFD in the bytes: the compiler would only produce noise. */
export function notTextFile(shown: string): string {
	return `${TOOL}: "${shown}" is not a UTF-8 text file (NUL or U+FFFD in the file)`
}

/** Over the 1 MiB cap. */
export function tooLarge(shown: string, bytes: number, cap: number): string {
	return `${TOOL}: "${shown}" is ${groupDigits(bytes)} bytes, over the ${cap}-byte cap`
}

// --- tool answers (never throw) -------------------------------------------

/** The extension is not one this engine checks. */
export function notCheckedExtension(shown: string): string {
	return `${TOOL}: ${shown} — not checked: only TypeScript (.ts/.tsx/.mts/.cts) and project-included JavaScript are checked`
}

/** No `tsconfig.json`/`jsconfig.json` above the file. */
export function notCheckedNoProject(shown: string): string {
	return `${TOOL}: ${shown} — not checked: no TypeScript project covers this file (no tsconfig.json or jsconfig.json above it)`
}

/** A project exists and does not include the file. */
export function notCheckedExcluded(shown: string, projectShown: string): string {
	return `${TOOL}: ${shown} — not checked: the project at ${projectShown} does not include this file (check "include", "files" and "exclude")`
}

/** The worker could not read the file after all (it vanished mid-check). */
export function notCheckedMessage(shown: string, message: string): string {
	return `${TOOL}: ${shown} — not checked: ${message}`
}

/** No `typescript` resolvable from the file upward (§C.4). */
export function unavailableNoTypescript(shown: string, from: string): string {
	return `${TOOL}: ${shown} — unavailable: this workspace has no typescript (looked for node_modules/typescript from ${from} up); install it with "npm i -D typescript"`
}

/**
 * The workspace's own compiler is there and was not trusted to run (§D.4).
 *
 * This is the answer to the attack the trust record exists for: a cloned
 * repository's `node_modules/typescript` executes at the first `.ts` edit, so it
 * does not execute at all until a person said so. The sentence names the file
 * that would have run and the one word that allows it.
 */
export function unavailableUntrusted(shown: string, compiler: string, refusal: CompilerRefusal): string {
	return `${TOOL}: ${shown} — unavailable: this workspace's own typescript (${compiler}) ${trustClause(refusal)}; set Z1_TRUST_CONFIG=1 to trust this directory`
}

/** `the checker exited (code 3)` or `the checker was killed (SIGKILL)`. */
export function checkerGone(detail: UnavailableDetail): string {
	if (detail.signal !== undefined && detail.signal !== null) {
		return `the checker was killed (${detail.signal})`
	}
	return `the checker exited (code ${String(detail.code ?? 0)})`
}

/** The child died (§C.4). */
export function unavailableExited(shown: string, detail: UnavailableDetail): string {
	return `${TOOL}: ${shown} — unavailable: ${checkerGone(detail)}; restart z1 to try again`
}

/** The child did not answer within the deadline; it was killed (§C.4). */
export function unavailableTimeout(shown: string, ms: number): string {
	return `${TOOL}: ${shown} — unavailable: no answer within ${String(ms)} ms; the checker was stopped (restart z1 to try again)`
}

/** `Z1_LSP=0` (§C.4). */
export function unavailableDisabled(shown: string): string {
	return `${TOOL}: ${shown} — unavailable: diagnostics are off (Z1_LSP=0)`
}

/** A project/config failure the worker reported; the message is its own. */
export function unavailableMessage(shown: string, message: string): string {
	return `${TOOL}: ${shown} — unavailable: ${message}`
}

/** The workspace's own config could not be read (§D.4 row 6). */
export function unavailableProject(shown: string, project: string): string {
	const name = basename(project)
	return `${TOOL}: ${shown} — unavailable: ${name} could not be read; check its JSON and the "files" and "include" lists`
}

// --- append-block sentences (once per run) --------------------------------

/** The child exited or was killed while diagnostics were on (§D.4). */
export function appendExited(detail: UnavailableDetail): string {
	return `diagnostics unavailable: ${checkerGone(detail)}; diagnostics are off for the rest of this session.`
}

/** The child did not answer within the deadline and was stopped (§D.4). */
export function appendTimeout(ms: number): string {
	return `diagnostics unavailable: no answer within ${String(ms)} ms; the checker was stopped, and diagnostics are off for the rest of this session.`
}

/** The workspace's own `tsconfig.json` could not be read (§D.4). */
export function appendProject(project: string): string {
	const name = basename(project)
	return `diagnostics unavailable: ${name} could not be read; diagnostics are off for the rest of this session.`
}

/** The restart budget is spent: the fifth start of this session is refused (§D.4). */
export function appendExhausted(starts: number): string {
	return `diagnostics unavailable: the checker failed ${String(starts)} times; diagnostics are off for the rest of this session.`
}

/**
 * The workspace's compiler was refused, so nothing was checked (§D.4).
 *
 * Not "diagnostics are off for the rest of this session" like the failures
 * above: this one is a decision the person can reverse in a second, and the
 * sentence says how.
 */
export function appendUntrusted(compiler: string, refusal: CompilerRefusal): string {
	return `diagnostics unavailable: this workspace's own typescript (${compiler}) ${trustClause(refusal)}; set Z1_TRUST_CONFIG=1 to trust this directory.`
}

// --- stderr warnings (once per session per reason) ------------------------

/** No compiler in the workspace. Silence for the model, one line for the person. */
export function warnNoTypescript(from: string): string {
	return `lsp: this workspace has no typescript (looked for node_modules/typescript from ${from} up); diagnostics are off for the rest of this session`
}

/**
 * The workspace's compiler is not trusted, so it was never loaded (§D.5).
 *
 * One line, once per session, naming the file a person has to decide about: the
 * alternative is a warning per edit for a repository nobody trusted yet.
 */
export function warnUntrusted(compiler: string, refusal: CompilerRefusal): string {
	return `lsp: ${compiler} ${trustClause(refusal)}: a workspace's own compiler runs its code; set Z1_TRUST_CONFIG=1 to trust this directory`
}

/**
 * The child exited, with the tail that explains why (§D.5).
 *
 * Two shapes, exactly: `… exited (code 3) before it was ready: <tail>` for a
 * death during the handshake, `… exited (code 1): <tail>` for one after it. The
 * tail is the caller's composition (the child's `fatal` line, then its stderr),
 * clipped here to 200 characters so one warning stays one line.
 */
export function warnExited(detail: UnavailableDetail, tail: string, beforeReady = false): string {
	const head = `lsp: ${checkerGone(detail)}${beforeReady ? ' before it was ready' : ''}`
	return tail.length > 0 ? `${head}: ${clipTail(tail)}` : head
}

/**
 * The child never finished the handshake and was stopped at the cap (§D.3).
 *
 * A killed child has no exit code, so this sentence quotes the cap that expired
 * instead of one: the two failures a checker can have before it is ready — it
 * exited itself, or it never started — must not read as the same fact.
 */
export function warnStartTimeout(ms: number): string {
	return `lsp: the checker did not start within ${String(ms)} ms and was stopped`
}

/** The child hung and was stopped (§D.5). */
export function warnTimeout(ms: number): string {
	return `lsp: the checker did not answer within ${String(ms)} ms and was stopped`
}

/** A project file could not be parsed (§D.4). */
export function warnProject(project: string, message: string): string {
	return `lsp: cannot read ${project}: ${message}`
}

/** The restart budget is gone (§D.4). */
export function warnExhausted(starts: number): string {
	return `lsp: the checker failed ${String(starts)} times; diagnostics are off for the rest of this session`
}

/** A module or MCP server already answered the tool's name (§F.1). */
export function warnDuplicateTool(): string {
	return `lsp: the run already had a tool "${TOOL}"; the host checker answers that name`
}

/** Clamp a child's last words to one line a person can read (§D.5). */
function clipTail(tail: string): string {
	const flat = tail.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
	return flat.length <= 200 ? flat : `${flat.slice(0, 199).trimEnd()}…`
}

/** The clause every refusal shares, so its four sentences cannot drift apart. */
function trustClause(refusal: CompilerRefusal): string {
	return refusal === 'changed' ? 'has changed since it was trusted' : 'has not been trusted to run'
}
