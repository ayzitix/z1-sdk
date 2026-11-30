/**
 * The matcher rule.
 *
 * Absent or `"*"` selects every tool; anything else is a regular expression
 * tested against the tool name **anchored**. Anchoring is the one deliberate
 * difference from the reference implementation and the reason this spec exists:
 * a matcher written `write` must not quietly become `overwrite`, or a guard
 * written for one tool would cover a different one.
 */

import { describe, expect, test } from 'vitest'

import { compileHookMatcher, hookMatcherMatches } from '../src/index.ts'

describe('hookMatcherMatches', () => {
	test('write, write|edit, *, absent and an anchored expression select exactly the intended names', () => {
		// Absent and `*` mean every tool, which is why a group may omit a matcher.
		expect(hookMatcherMatches(undefined, 'write')).toBe(true)
		expect(hookMatcherMatches('*', 'anything.at.all')).toBe(true)

		expect(hookMatcherMatches('write', 'write')).toBe(true)
		expect(hookMatcherMatches('write', 'read')).toBe(false)

		expect(hookMatcherMatches('write|edit', 'write')).toBe(true)
		expect(hookMatcherMatches('write|edit', 'edit')).toBe(true)
		expect(hookMatcherMatches('write|edit', 'read')).toBe(false)

		// The anchoring: `write` is not a prefix match, and `write` alone is not a
		// substring match either.
		expect(hookMatcherMatches('write', 'overwrite')).toBe(false)
		expect(hookMatcherMatches('write', 'write_all')).toBe(false)
		expect(hookMatcherMatches('write|edit', 'rewrite')).toBe(false)

		// A pattern that needs the middle of a name says so.
		expect(hookMatcherMatches('fs\\..*', 'fs.write')).toBe(true)
		expect(hookMatcherMatches('fs\\..*', 'xfs.write')).toBe(false)

		// A single compiled expression is reused across calls, so the last match of
		// one call cannot leak a `lastIndex` into the next.
		const compiled = compileHookMatcher('write|edit')
		expect(compiled.test('write')).toBe(true)
		expect(compiled.test('write')).toBe(true)
	})
})
