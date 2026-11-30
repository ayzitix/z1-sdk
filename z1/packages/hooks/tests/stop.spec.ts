/**
 * `Stop`: one continuation, never a loop (§B.7, §I.4).
 *
 * A `Stop` hook that exits 2 asks for one more turn, and the reason becomes the
 * next turn's user message prefixed `--- hook: Stop[1] ---`. Two would be a loop
 * with a nicer name, so the second answer is final: the hook still runs and its
 * verdict is still recorded, but with `stopHookActive: true` the block is
 * ignored — the answer is printed. That rule lives here, in the package, rather
 * than in a caller, because two callers would be two chances to loop.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { hookBlockMessage } from '../src/index.ts'
import { loadFile } from './fixtures.ts'
import {
	argvHook,
	hookLines,
	hooksDocument,
	removeDirectory,
	serviceFor,
	temporaryDirectory,
	writeScript,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
	root = await temporaryDirectory('stop')
})

afterAll(async () => {
	await removeDirectory(root)
})

describe('a Stop hook that blocks', () => {
	test('produces exactly one continuation, and a second block on it is ignored', async () => {
		const workspace = join(root, 'stop')
		mkdirSync(workspace, { recursive: true })
		const script = writeScript(
			workspace,
			'again.mjs',
			["process.stderr.write('two tests still fail\\n')", 'process.exit(2)', ''].join('\n'),
		)
		const file = join(workspace, 'hooks.json')
		writeFileSync(
			file,
			JSON.stringify(hooksDocument({ Stop: [{ hooks: [argvHook(script)] }] })),
			'utf8',
		)

		const fixture = serviceFor(loadFile({ workspace, file }), { workspace })
		try {
			// The first answer: one continuation, and the message it becomes.
			const first = await fixture.service.fire('Stop', {
				stopHookActive: false,
				toolCallCount: 7,
				lastAssistantMessage: 'Done.',
			})
			expect(first.blocked).toBe(true)
			expect(first.label).toBe('Stop[1]')
			expect(hookBlockMessage(first)).toBe('--- hook: Stop[1] ---\ntwo tests still fail')

			// The continuation's answer: the hook runs, the block is recorded, the
			// turn is not extended again.
			const second = await fixture.service.fire('Stop', {
				stopHookActive: true,
				toolCallCount: 9,
				lastAssistantMessage: 'Still done.',
			})
			expect(second.blocked).toBe(false)
			expect(second.runs.map((run) => run.outcome)).toEqual(['block'])
			expect(hookLines(fixture.lines)).toEqual([
				'hooks · Stop[1] · ignored · one continuation at most',
			])
		} finally {
			await fixture.dispose()
		}
	})
})
