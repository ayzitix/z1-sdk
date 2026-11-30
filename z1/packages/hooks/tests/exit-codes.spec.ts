/**
 * Exit 2 means "block" only where there is something to block (§B.6).
 *
 * On `PostToolUse` the tool has already run: there is nothing left to refuse, so
 * an exit 2 is a **failure** — the result is unchanged, one line is printed, and
 * the run continues. Reading it as a block would leave the turn in a state nobody
 * designed (`ref:` ZCode's `createExitCodeBlockOutput`, which answers
 * `continue:false` there).
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { loadFile } from './fixtures.ts'
import {
	argvHook,
	hookLines,
	hooksDocument,
	removeDirectory,
	serviceFor,
	temporaryDirectory,
	toolFixture,
	writeScript,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
	root = await temporaryDirectory('exit-codes')
})

afterAll(async () => {
	await removeDirectory(root)
})

describe('exit 2 on PostToolUse', () => {
	test('is a failure that leaves the tool result unchanged and prints one line, not a block', async () => {
		const workspace = join(root, 'post')
		mkdirSync(workspace, { recursive: true })
		// No stderr: the reason line then reads exactly `exit 2`, which is what a
		// person greps for when a formatter decides the file is wrong.
		const script = writeScript(workspace, 'reject.mjs', 'process.exit(2)\n')
		const file = join(workspace, 'hooks.json')
		writeFileSync(
			file,
			JSON.stringify(
				hooksDocument({
					PostToolUse: [{ matcher: 'write', hooks: [argvHook(script)] }],
				}),
			),
			'utf8',
		)

		const fixture = serviceFor(loadFile({ workspace, file }), { workspace })
		const tools = toolFixture({ write: () => 'wrote 41 lines to src/uploader.ts' })
		try {
			const result = await fixture.service
				.toolService({ inner: tools.service })
				.call('write', { path: 'uploader.ts' })

			// The result survives verbatim: no block, no appended context, no failure
			// the model reads.
			expect(result).toBe('wrote 41 lines to src/uploader.ts')
			expect(tools.calls).toHaveLength(1)
			expect(hookLines(fixture.lines)).toEqual(['hooks · PostToolUse[1] failed · exit 2'])
			expect(fixture.runs[0]?.outcome).toBe('failure')
		} finally {
			await fixture.dispose()
		}
	})
})
