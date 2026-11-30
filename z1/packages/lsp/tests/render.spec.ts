/**
 * The renderer, byte for byte (test 18 of §G).
 *
 * One golden string pins the whole pipeline: filter, dedupe, sort, cap, glyphs,
 * header and the clipped message. The order asserted here is §E.2's — severity
 * rank, then line — and the brief's own §E.5 illustration puts the warning
 * between two errors, which is the one place the two sections disagree. §E.2 is
 * the normative rule ("the first line of a block is always the most severe,
 * topmost problem"), so that is what this file pins.
 *
 * The long message is built so its first 199 characters are the brief's text: the
 * brief's clipped line is 203 characters before the ellipsis, which no 200-char
 * bound can produce, so the assertion is "identical bytes, clipped at 200 with
 * `…`" rather than repeating an illustration that cannot be exact.
 *
 * @module tests/render
 */

import { describe, expect, test } from 'vitest'

import {
	APPEND_MAX_CHARS,
	APPEND_MAX_LINES,
	SEVERITY_GLYPHS,
	countsPhrase,
	diagnosticKey,
	diagnosticLine,
	diffAgainstBaseline,
	normalizeMessage,
	prepareDiagnostics,
	renderAppendBlock,
	renderToolAnswer,
} from '../src/render.js'
import type { Diagnostic } from '../src/types.js'

function error(line: number, col: number, message: string, code = 'TS2304'): Diagnostic {
	return { line, col, endLine: line, endCol: col + 1, severity: 'error', code, message }
}

const LONG_PREFIX =
	"Cannot find name 'alsoMispelled' — did you mean 'alsoMisspelled', declared at 12:5? A long message that keeps going past the two-hundredth character and is therefore clipped at the bound with an ellipsis and then keeps going for another two hundred characters because a compiler message can be arbitrarily long"
const LONG_MESSAGE = `${LONG_PREFIX} and this tail never reaches a transcript`

describe('the append block', () => {
	test('18 · mixed severities dedupe, sort and clip into the golden string', () => {
		const diagnostics = prepareDiagnostics([
			{ ...error(14, 7, "'probe' is declared but its value is never read.", 'TS6133'), severity: 'warning' },
			error(31, 9, "Cannot find name 'mispelled'."),
			error(12, 5, "Type 'string' is not assignable to type 'number'.", 'TS2322'),
			// The duplicate of the error at 12:5: same severity, position, code and text.
			error(12, 5, "Type 'string' is not assignable to type 'number'.", 'TS2322'),
			error(40, 1, LONG_MESSAGE),
		])

		expect(diagnostics).toHaveLength(4)
		const clipped = `${LONG_MESSAGE.slice(0, 199).trimEnd()}…`
		const golden = [
			'diagnostics: 4 in src/a.ts (3 errors, 1 warning)',
			"✖ 12:5 TS2322 Type 'string' is not assignable to type 'number'.",
			'✖ 31:9 TS2304 Cannot find name \'mispelled\'.',
			`✖ 40:1 TS2304 ${clipped}`,
			"⚠ 14:7 TS6133 'probe' is declared but its value is never read.",
		].join('\n')

		const block = renderAppendBlock({ shown: 'src/a.ts', diagnostics, baseline: undefined })
		expect(block?.text).toBe(golden)
		// The clipped line is exactly the bound, ellipsis included.
		expect(diagnosticLine(diagnostics[2] as Diagnostic)).toHaveLength('✖ 40:1 TS2304 '.length + 200)
	})

	test('a clean file renders nothing at all', () => {
		expect(renderAppendBlock({ shown: 'src/a.ts', diagnostics: [], baseline: undefined })).toBeUndefined()
	})

	test('the four shapes of §B.5', () => {
		const first = prepareDiagnostics([error(12, 5, 'a'), error(31, 9, 'b')])
		const keys = new Set(first.map(diagnosticKey))

		expect(renderAppendBlock({ shown: 'src/a.ts', diagnostics: first, baseline: undefined })?.text).toBe(
			['diagnostics: 2 in src/a.ts (2 errors)', '✖ 12:5 TS2304 a', '✖ 31:9 TS2304 b'].join('\n'),
		)
		expect(renderAppendBlock({ shown: 'src/a.ts', diagnostics: first, baseline: keys })?.text).toBe(
			'diagnostics: 2 in src/a.ts — unchanged',
		)

		const moved = prepareDiagnostics([error(12, 5, 'a'), error(40, 1, 'c'), error(44, 1, 'd')])
		expect(renderAppendBlock({ shown: 'src/a.ts', diagnostics: moved, baseline: keys })?.text).toBe(
			['diagnostics: 2 new in src/a.ts (3 total)', '✖ 40:1 TS2304 c', '✖ 44:1 TS2304 d'].join('\n'),
		)

		const fixed = prepareDiagnostics([error(12, 5, 'a')])
		expect(renderAppendBlock({ shown: 'src/a.ts', diagnostics: fixed, baseline: keys })?.text).toBe(
			'diagnostics: 0 new in src/a.ts (1 fixed)',
		)
	})

	test('a block stops at 20 lines and 1 000 characters and says what it hid', () => {
		const many = prepareDiagnostics(
			Array.from({ length: 500 }, (_value, index) =>
				error(index + 1, 5, "Type 'string' is not assignable to type 'number'.", 'TS2322'),
			),
		)
		const block = renderAppendBlock({ shown: 'src/a.ts', diagnostics: many, baseline: undefined })
		const lines = block?.text.split('\n') ?? []
		expect(block?.text.length).toBeLessThanOrEqual(APPEND_MAX_CHARS)
		expect(lines.length - 1).toBeLessThanOrEqual(APPEND_MAX_LINES)
		expect(lines[0]).toBe('diagnostics: 500 in src/a.ts (500 errors)')
		expect(lines.at(-1)).toMatch(/^\(\+\d+ more — lsp\.diagnostics \{"file":"src\/a\.ts"\}\)$/)
		const hidden = Number(/^\(\+(\d+) more/.exec(lines.at(-1) ?? '')?.[1] ?? '0')
		expect(hidden).toBe(500 - (lines.length - 2))
	})
})

describe('the tool answer', () => {
	test('a clean file carries the duration and no list', () => {
		expect(
			renderToolAnswer({ shown: 'src/a.ts', diagnostics: [], durationMs: 245, max: 50 }),
		).toBe('lsp.diagnostics: src/a.ts — no problems · 245 ms')
	})

	test('a capped answer lists max lines and a footer', () => {
		const three = prepareDiagnostics([
			error(12, 5, 'a'),
			error(14, 7, 'b'),
			error(31, 9, 'c'),
		])
		expect(renderToolAnswer({ shown: 'src/a.ts', diagnostics: three, durationMs: 245, max: 2 })).toBe(
			[
				'lsp.diagnostics: src/a.ts — 3 problems (3 errors) · 245 ms',
				'✖ 12:5 TS2304 a',
				'✖ 14:7 TS2304 b',
				'(+1 more — raise max to see them)',
			].join('\n'),
		)
	})

	test('a message never becomes two lines', () => {
		expect(normalizeMessage('a\r\nb\tc\u0000d', 200)).toBe('a b c d')
		expect(countsPhrase(prepareDiagnostics([error(1, 1, 'x')]))).toBe('1 error')
		expect(SEVERITY_GLYPHS.warning).toBe('⚠')
	})

	test('a baseline diff counts what moved in both directions', () => {
		const before = prepareDiagnostics([error(1, 1, 'a'), error(2, 1, 'b'), error(3, 1, 'c')])
		const after = prepareDiagnostics([error(2, 1, 'b'), error(4, 1, 'd')])
		const diff = diffAgainstBaseline(after, new Set(before.map(diagnosticKey)))
		expect(diff.fresh).toHaveLength(1)
		expect(diff.fixed).toBe(2)
	})
})
