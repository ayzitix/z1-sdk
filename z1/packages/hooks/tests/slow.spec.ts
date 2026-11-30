/**
 * Slow is not hung (§C.3).
 *
 * A hook that finishes at 80 % of its deadline is a hook that succeeded: its
 * verdict is used exactly as a fast hook's would be, nothing is degraded,
 * retried or raced, and the person gets exactly one status line so they know why
 * the call took a second. The line carries the elapsed time, which is why it is
 * printed when the hook returns rather than when it starts — a number printed at
 * 300 ms would say `0.3s` about a hook that went on to take eight.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { loadFile } from './fixtures.ts'
import {
	argvHook,
	hooksDocument,
	removeDirectory,
	serviceFor,
	temporaryDirectory,
	toolFixture,
	writeScript,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
	root = await temporaryDirectory('slow')
})

afterAll(async () => {
	await removeDirectory(root)
})

describe('a hook that is slow but finishes', () => {
	test('returns its verdict and emits exactly one status line with the elapsed time', async () => {
		const workspace = join(root, 'slow')
		mkdirSync(workspace, { recursive: true })
		// 1 200 ms of a 3 000 ms deadline: slow (past the 300 ms status-line
		// threshold) but nowhere near hung, with enough slack that a loaded machine
		// does not turn a verdict into a timeout.
		const script = writeScript(
			workspace,
			'slow.mjs',
			[
				'setTimeout(() => {',
				"  process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'guarded after a pause' }) + '\\n')",
				'}, 1_200)',
				'',
			].join('\n'),
		)
		const file = join(workspace, 'hooks.json')
		writeFileSync(
			file,
			JSON.stringify(
				hooksDocument({
					PreToolUse: [{ matcher: 'write', hooks: [argvHook(script, { timeoutMs: 3_000 })] }],
				}),
			),
			'utf8',
		)

		const fixture = serviceFor(loadFile({ workspace, file }), { workspace })
		const tools = toolFixture({ write: () => 'wrote' })
		try {
			const service = fixture.service.toolService({ inner: tools.service })
			await expect(service.call('write', { path: 'a.ts' })).rejects.toThrow(
				'tool "write" was blocked by a PreToolUse hook (PreToolUse[1]): guarded after a pause',
			)
			expect(tools.calls).toHaveLength(0)

			// One line, and it is the status line: a slow hook that decided is not a
			// failure, so nothing else is printed.
			expect(fixture.lines).toHaveLength(1)
			expect(fixture.lines[0]).toMatch(/^· hook PreToolUse\[1\] · \d\.\ds$/)
			expect(fixture.runs[0]?.outcome).toBe('deny')
		} finally {
			await fixture.dispose()
		}
	})
})
