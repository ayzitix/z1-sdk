/**
 * The two things a run reads: the block appended to a mutation's result, and the
 * `lsp.diagnostics` tool (§B, §C).
 *
 * **Why a decorator and not the module.** `z1-tools` cannot host this feature: a
 * module's `ctx.process` gives a background task with no stdin
 * (`z1-tools/lib/process.js`), and a module cannot reach a per-run host tool
 * (`bootstrap/src/runtime.ts` hands modules a mock service). So the append lives
 * in the host, in the one place that already owns long-lived children, and
 * `z1-tools` keeps its bytes and its sixty-five exact-string assertions (§B.6).
 *
 * The rules that are easy to break and were written down for that reason:
 *
 * - **Append, never replace.** A result with nothing to say is byte-identical to
 *   today's, which is what makes the module's assertions irrelevant to this
 *   change (§B.4 rule 1).
 * - **Never on failure, never a failure.** The decorator sees only a returned
 *   value — a throw has already become `{ error }` one layer up — and every
 *   failure of its own is swallowed, so `isError` cannot change (§B.4 rules 2–3).
 * - **Silence is the default.** No diagnostics, no block, no "0 problems" line.
 * - **One blank line, no trailing newline**, so the console's `size` grows by
 *   exactly the block (§B.4 rule 6).
 *
 * The baseline is **per run**: this decorator is one per run, so its map dies
 * with it. A second run has a fresh transcript and has not been told anything
 * yet, which is exactly what the map means (§D.3).
 *
 * @module @z1/lsp/service
 */

import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, resolve, sep } from 'node:path'

import type { Json, ToolSchema } from '@z1/node'
import type { ToolService } from '@z1/runtime'

import {
	appendExhausted,
	appendExited,
	appendProject,
	appendTimeout,
	appendUntrusted,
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
	warnDuplicateTool,
} from './errors.js'
import {
	APPEND_MAX_CHARS,
	TOOL_DEFAULT_MAX,
	TOOL_MAX_LINES,
	filterSeverity,
	prepareDiagnostics,
	renderAppendBlock,
	renderToolAnswer,
} from './render.js'
import type { CheckResult, LspLog, UnavailableDetail } from './types.js'

/** The tool's public name (§F.1). */
export const TOOL_NAME = 'lsp.diagnostics'

/** Extensions this engine will check at all (§A.5). */
export const CHECKED_EXTENSIONS: ReadonlySet<string> = new Set([
	'.ts',
	'.tsx',
	'.mts',
	'.cts',
	'.js',
	'.jsx',
	'.mjs',
	'.cjs',
])

/** Calls whose result can carry a block, and the files they touched (§B.2). */
const CHECKED_CALLS: ReadonlySet<string> = new Set(['write', 'edit', 'apply_patch'])

/** Directories the append path never checks (§A.5). */
const SKIP_SEGMENTS: readonly string[] = ['node_modules', '.git', '.z1', 'dist']

/** Files per `apply_patch` that are checked; the sixth is named in the footer. */
export const MAX_PATCH_FILES = 5

/** The same cap the worker enforces; the tool refuses before it reads (§C.3). */
export const MAX_FILE_BYTES = 1024 * 1024

/** Owner marker of z1's session store (`session/src/paths.ts`). */
const SESSION_MARKER = '.z1-sessions'

/**
 * The model-facing description, verbatim from §C.1.
 *
 * It says what the tool answers *and* when not to call it, because the block
 * already arrives with every edit: a model that re-checks after each edit would
 * spend a turn learning what it was told.
 */
export const TOOL_DESCRIPTION =
	'Report TypeScript diagnostics for one file: the errors the workspace\'s own `typescript` finds in the project that file belongs to (the nearest tsconfig.json or jsconfig.json above it). `file` is a path inside the workspace, `max` caps the lines (default 50, at most 200) and `severity: "error"` drops warnings. The answer is a header with the counts, then one line per diagnostic — `✖ line:col TS1234 message`. Diagnostics for an edit already arrive with the edit result: call this to re-check a file you did not edit, to read past a cap, or to verify after a `shell` command. A file no project covers, or a workspace without `typescript`, answers `not checked:` or `unavailable:` with the reason instead of failing.'

/** The tool's declaration, appended to the run's inventory (§C.1). */
export const DIAGNOSTICS_TOOL: ToolSchema = {
	name: TOOL_NAME,
	description: TOOL_DESCRIPTION,
	parameters: {
		type: 'object',
		additionalProperties: false,
		required: ['file'],
		properties: {
			file: {
				type: 'string',
				description:
					'Path inside the workspace: relative paths resolve there, absolute paths must land inside it.',
			},
			max: {
				type: 'integer',
				minimum: 1,
				maximum: 200,
				description: 'Most diagnostics to list; defaults to 50.',
			},
			severity: {
				type: 'string',
				enum: ['all', 'error'],
				description: '`error` lists errors only (default `all`).',
			},
		},
	},
}

/** What the decorator needs from its engine. */
export interface DiagnosticsSource {
	readonly workspace: string
	readonly log: LspLog
	check(input: { readonly file: string }): Promise<CheckResult>
}

/** A path the decorator decided to check. */
interface Candidate {
	readonly real: string
	readonly shown: string
}

/**
 * Wrap a run's tool service.
 *
 * `list()` appends the tool at the **end**, so the module's familiar order is
 * unchanged; a name the run already answered is replaced by ours with one
 * warning, the way `skill.load` behaves (§F.1). Every other name goes to `inner`
 * untouched — same arguments, same result, same throw.
 */
export function createDiagnosticsToolService(
	source: DiagnosticsSource,
	input: { readonly inner: ToolService },
): ToolService {
	const inner = input.inner
	const workspace = resolve(source.workspace)
	/** `(real path) → keys the model last saw`; cleared with this decorator (§B.5). */
	const baseline = new Map<string, ReadonlySet<string>>()
	/** One failure sentence per run, so a crash costs a transcript one line (§D.4). */
	let warnedUnavailable = false
	let warnedDuplicate = false

	/** The sentence an edit result carries, or `undefined` for silence (§D.4). */
	function failureSentence(detail: UnavailableDetail): string | undefined {
		switch (detail.reason) {
			case 'disabled':
			case 'no-typescript':
				// A workspace without a compiler is normal: silence, one stderr line.
				return undefined
			case 'untrusted':
				// Not silence: the compiler is there and this run refused to load it,
				// which is a fact about the workspace the model must not guess at.
				return appendUntrusted(
					shownPath(workspace, detail.typescript ?? workspace),
					detail.trust ?? 'untrusted',
				)
			case 'exit':
				return appendExited(detail)
			case 'exhausted':
				return appendExhausted(detail.starts ?? 4)
			case 'timeout':
				return appendTimeout(detail.ms ?? 0)
			case 'project-error':
				return appendProject(detail.project ?? 'tsconfig.json')
		}
	}

	/** The files one successful call touched, in result order (§B.2). */
	function candidatesOf(name: string, args: Json, result: string): string[] {
		if (name === 'edit') {
			// `no change:` means the bytes on disk are what they were; nothing to check.
			if (result.startsWith('no change')) return []
			const path = pathArgument(args)
			return path === undefined ? [] : [path]
		}
		if (name === 'write') {
			// The one write whose bytes a checker cannot judge: it replaced a binary.
			if (result.includes('replaced a file the tools read as binary')) return []
			const path = pathArgument(args)
			return path === undefined ? [] : [path]
		}
		if (name === 'apply_patch') return patchFiles(result)
		return []
	}

	/**
	 * The `apply_patch` result's per-file lines, minus the ones it marked
	 * `(no change)`.
	 *
	 * The format is documented in `z1-tools/lib/patch.js` (`applyPatch`): a header
	 * line, then one `path (notes)` line per file. A line that does not match is
	 * skipped, so a format change degrades to "no block", never to a wrong block.
	 */
	function patchFiles(result: string): string[] {
		const files: string[] = []
		const lines = result.split('\n')
		for (const line of lines.slice(1)) {
			const match = /^(.*) \((.*)\)$/.exec(line)
			const path = match?.[1]
			const notes = match?.[2]
			if (path === undefined || notes === undefined) continue
			if (notes.includes('no change')) continue
			files.push(path)
		}
		return files
	}

	/** `args.path` for `write`/`edit`, and nothing else. */
	function pathArgument(args: Json): string | undefined {
		if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
		const value = (args as Record<string, Json>)['path']
		return typeof value === 'string' && value.length > 0 ? value : undefined
	}

	/** Real path, or `undefined` when the candidate is not one this path checks. */
	function locate(raw: string): Candidate | undefined {
		const target = resolve(workspace, raw)
		if (!inside(target)) return undefined
		if (storeOf(target) !== undefined) return undefined
		const segments = target.slice(workspace.length).split(sep).map((part) => part.toLowerCase())
		if (segments.some((part) => SKIP_SEGMENTS.includes(part))) return undefined
		if (!CHECKED_EXTENSIONS.has(extname(target).toLowerCase())) return undefined
		const real = realPathOf(target)
		try {
			if (!statSync(real).isFile()) return undefined
		} catch {
			return undefined
		}
		return { real, shown: shownPath(workspace, real) }
	}

	/** Containment: the workspace itself or something below it, case-folded on win32. */
	function inside(target: string): boolean {
		const base = workspace.endsWith(sep) ? workspace : `${workspace}${sep}`
		const fold = (value: string): string =>
			process.platform === 'win32' ? value.toLowerCase() : value
		return fold(target) === fold(workspace) || fold(target).startsWith(fold(base))
	}

	/** The session-store directory above a path, if any (`z1/sessions/.z1-sessions`). */
	function storeOf(target: string): string | undefined {
		let directory = dirname(target)
		for (;;) {
			try {
				if (statSync(resolve(directory, SESSION_MARKER)).isFile()) return directory
			} catch {
				// No marker here; keep walking.
			}
			if (directory === workspace) return undefined
			const parent = dirname(directory)
			if (parent === directory) return undefined
			directory = parent
		}
	}

	/** The real path of the nearest existing parent, with the rest re-joined. */
	function realPathOf(target: string): string {
		let existing = target
		const rest: string[] = []
		for (;;) {
			try {
				const real = realpathSync(existing)
				return rest.length === 0 ? real : resolve(real, ...rest.reverse())
			} catch {
				const parent = dirname(existing)
				if (parent === existing) return target
				rest.push(basename(existing))
				existing = parent
			}
		}
	}

	/** Run the checks a mutation earned, and append what they said (§B.4). */
	async function appendTo(name: string, args: Json, result: string): Promise<string> {
		const candidates = candidatesOf(name, args, result)
		if (candidates.length === 0) return result
		const blocks: string[] = []
		const skipped: string[] = []
		let budget = APPEND_MAX_CHARS
		let checked = 0
		for (const raw of candidates) {
			if (checked >= MAX_PATCH_FILES) {
				const located = locate(raw)
				if (located !== undefined) skipped.push(located.shown)
				continue
			}
			const located = locate(raw)
			if (located === undefined) continue
			checked += 1
			const answer = await source.check({ file: located.real })
			if (answer.status === 'not-checked') continue
			if (answer.status === 'unavailable') {
				if (warnedUnavailable) continue
				const sentence = failureSentence(answer.detail)
				if (sentence === undefined) continue
				warnedUnavailable = true
				blocks.push(sentence)
				continue
			}
			const block = renderAppendBlock({
				shown: located.shown,
				diagnostics: prepareDiagnostics(answer.diagnostics),
				baseline: baseline.get(located.real),
			})
			if (block === undefined) {
				// Nothing moved and nothing was fixed: a clean file has no baseline, so
				// the next problem is a first check again, not "1 new".
				baseline.delete(located.real)
				continue
			}
			baseline.set(located.real, new Set(block.keys))
			// One `apply_patch` result shares one budget: the first block is worth
			// a full 1 000 characters, a second only what is left (§E.4).
			if (block.text.length > budget) {
				skipped.push(located.shown)
				continue
			}
			budget -= block.text.length
			blocks.push(block.text)
		}
		if (skipped.length > 0) {
			const rest = skipped.length === 1 ? 'file' : 'files'
			blocks.push(`(+${String(skipped.length)} more ${rest} — ${TOOL_NAME} ${skipped[0] ?? ''})`.trimEnd())
		}
		if (blocks.length === 0) return result
		return `${result}\n\n${blocks.join('\n\n')}`
	}

	/** One `lsp.diagnostics` call: an answer, or an argument error (§C.4, §C.5). */
	async function runTool(args: Json): Promise<string> {
		const record =
			typeof args === 'object' && args !== null && !Array.isArray(args)
				? (args as Record<string, Json>)
				: {}
		const rawFile = record['file']
		if (typeof rawFile !== 'string' || rawFile.length === 0) throw new Error(badFile())

		const rawMax = record['max']
		if (
			rawMax !== undefined &&
			(typeof rawMax !== 'number' || !Number.isInteger(rawMax) || rawMax < 1 || rawMax > TOOL_MAX_LINES)
		) {
			throw new Error(badMax())
		}
		const max = rawMax === undefined ? TOOL_DEFAULT_MAX : rawMax
		const rawSeverity = record['severity']
		if (rawSeverity !== undefined && rawSeverity !== 'all' && rawSeverity !== 'error') {
			throw new Error(badSeverity())
		}
		const severity = rawSeverity === 'error' ? 'error' : 'all'

		const target = resolve(workspace, rawFile)
		if (!inside(target)) throw new Error(outsideWorkspace(rawFile))
		const store = storeOf(target)
		if (store !== undefined) throw new Error(sessionStore(shownPath(workspace, store)))

		const real = realPathOf(target)
		const shown = shownPath(workspace, real)
		let size: number
		try {
			const stats = statSync(real)
			if (!stats.isFile()) throw new Error(notRegularFile(shown))
			size = stats.size
		} catch (error) {
			const code = (error as { code?: unknown }).code
			if (typeof code === 'string') throw new Error(cannotRead(shown, code))
			throw error
		}
		if (size > MAX_FILE_BYTES) throw new Error(tooLarge(shown, size, MAX_FILE_BYTES))
		const bytes = readFileSync(real)
		if (bytes.includes(0) || bytes.toString('utf8').includes('\uFFFD')) {
			throw new Error(notTextFile(shown))
		}
		if (!CHECKED_EXTENSIONS.has(extname(real).toLowerCase())) {
			return notCheckedExtension(shown)
		}

		const answer = await source.check({ file: real })
		if (answer.status === 'ok') {
			return renderToolAnswer({
				shown,
				diagnostics: filterSeverity(answer.diagnostics, severity),
				durationMs: answer.durationMs,
				max,
			})
		}
		if (answer.status === 'not-checked') {
			if (answer.reason === 'no-project') return notCheckedNoProject(shown)
			if (answer.reason === 'not-in-project') {
				return notCheckedExcluded(shown, shownPath(workspace, answer.project ?? workspace))
			}
			if (answer.reason === 'extension') return notCheckedExtension(shown)
			return notCheckedMessage(shown, answer.message ?? 'the checker could not read this file')
		}
		switch (answer.detail.reason) {
			case 'disabled':
				return unavailableDisabled(shown)
			case 'no-typescript':
				return unavailableNoTypescript(shown, shown)
			case 'untrusted':
				return unavailableUntrusted(
					shown,
					shownPath(workspace, answer.detail.typescript ?? workspace),
					answer.detail.trust ?? 'untrusted',
				)
			case 'exit':
			case 'exhausted':
				return unavailableExited(shown, answer.detail)
			case 'timeout':
				return unavailableTimeout(shown, answer.detail.ms ?? 6_000)
			case 'project-error':
				return unavailableProject(shown, answer.detail.project ?? 'tsconfig.json')
			default:
				return unavailableMessage(shown, answer.detail.message ?? 'the checker could not answer')
		}
	}

	const service: ToolService = {
		list: async () => {
			const schemas = await inner.list()
			const clash = schemas.some((schema) => schema.name === TOOL_NAME)
			if (clash && !warnedDuplicate) {
				warnedDuplicate = true
				source.log('warn', warnDuplicateTool())
			}
			// Ours replaces a shadowed name and always sits last (§F.1).
			return [...schemas.filter((schema) => schema.name !== TOOL_NAME), DIAGNOSTICS_TOOL]
		},

		// A hook or a checkpoint layer above still sees the inner declaration.
		...(inner.mutations === undefined
			? {}
			: { mutations: async (name: string, args: Json) => await inner.mutations?.(name, args) ?? [] }),

		call: async (name: string, args: Json): Promise<Json> => {
			if (name === TOOL_NAME) return await runTool(args)
			if (!CHECKED_CALLS.has(name)) return await inner.call(name, args)
			const result = await inner.call(name, args)
			if (typeof result !== 'string') return result
			try {
				return await appendTo(name, args, result)
			} catch {
				// A checker is never allowed to fail an edit (§B.4 rule 3).
				return result
			}
		},
	}

	return service
}
