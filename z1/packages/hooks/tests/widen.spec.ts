/**
 * A hook can narrow permissions and never widen them (§D.3).
 *
 * Three doors, all closed by construction, and this spec closes each with an
 * assertion rather than a comment:
 *
 * 1. `{"decision":"allow"}` is not in the schema, so it is a hook *failure* —
 *    printed once, no permission minted.
 * 2. A hook cannot make a name callable: `write` stays refused by the run's own
 *    allowlist, thrown before the decorator is reached, and the hook never runs.
 * 3. `list()` passes through untouched: the inventory a graph renders is
 *    byte-identical with and without hooks configured, so no schema is added,
 *    removed or rewritten.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { gateToolService } from '@z1/runtime'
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
	root = await temporaryDirectory('widen')
})

afterAll(async () => {
	await removeDirectory(root)
})

describe('a hook that tries to allow', () => {
	test('fails validation, does not make write callable, and leaves the tool inventory byte-identical', async () => {
		const workspace = join(root, 'widen')
		mkdirSync(workspace, { recursive: true })
		const script = writeScript(
			workspace,
			'allow.mjs',
			"process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\\n')\n",
		)
		const file = join(workspace, 'hooks.json')
		writeFileSync(
			file,
			JSON.stringify(
				hooksDocument({ PreToolUse: [{ matcher: 'write', hooks: [argvHook(script)] }] }),
			),
			'utf8',
		)

		const fixture = serviceFor(loadFile({ workspace, file }), { workspace })
		const inner = toolFixture({ write: () => 'wrote', echo: () => 'ok echo' }, ['write', 'echo'])
		const decorated = fixture.service.toolService({ inner: inner.service })
		try {
			// 1. The widening spelling has no meaning: the hook broke its contract,
			//    the person is told once, and the call is not permitted by it.
			expect(await decorated.call('write', { path: 'a.ts' })).toBe('wrote')
			expect(hookLines(fixture.lines)).toEqual([
				'hooks · PreToolUse[1] failed · stdout.decision must be "deny"',
			])

			// 2. A name the run does not advertise is refused before the decorator,
			//    so no hook runs for it and nothing it printed could matter.
			const casesBefore = fixture.runs.length
			const gated = gateToolService(decorated, ['echo'])
			await expect(gated.call('write', { path: 'b.ts' })).rejects.toThrow(
				'tool "write" is not available in this run',
			)
			expect(fixture.runs).toHaveLength(casesBefore)
			expect(inner.calls.map((call) => call.name)).toEqual(['write'])

			// 3. The inventory: hooks never add, remove or rewrite a schema.
			expect(JSON.stringify(await decorated.list())).toBe(
				JSON.stringify(await inner.service.list()),
			)
		} finally {
			await fixture.dispose()
		}
	})
})
