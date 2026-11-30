/**
 * The output cap, and why a capped hook has no opinion (§B.6, §C.4).
 *
 * `runProcess` counts stdout and stderr against one shared budget. Past it the
 * hook outcome is `output_limit` — a failure, **even with exit 0** — because what
 * arrived is a prefix of a JSON object and a prefix is not a decision. The test
 * makes that concrete: the hook prints a perfectly valid `deny` object and then
 * floods, so a reader that parsed the head would block a call the hook never
 * finished explaining.
 *
 * Then `onError` decides what a failure means, on the two blocking events only:
 * `allow` (the default) lets the call through, `deny` turns it into a block whose
 * reason is `output limit reached`.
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
	root = await temporaryDirectory('caps')
})

afterAll(async () => {
	await removeDirectory(root)
})

/** A hook that says `deny` and then prints 1 MiB, so the prefix would parse. */
function floodScript(directory: string): string {
	return writeScript(
		directory,
		'flood.mjs',
		[
			"process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'from the prefix' }))",
			"process.stdout.write('x'.repeat(1024 * 1024))",
			'',
		].join('\n'),
	)
}

/** A workspace whose `PreToolUse` hook floods, with a 1 KiB output budget. */
function floodWorkspace(label: string, onError: 'allow' | 'deny'): string {
	const workspace = join(root, label)
	mkdirSync(workspace, { recursive: true })
	const script = floodScript(workspace)
	const file = join(workspace, 'hooks.json')
	writeFileSync(
		file,
		JSON.stringify({
			schemaVersion: 1,
			defaults: { maxOutputBytes: 1_024 },
			hooks: {
				PreToolUse: [{ matcher: 'write', hooks: [argvHook(script, { onError })] }],
			},
		}),
		'utf8',
	)
	return file
}

describe('a hook that floods its output', () => {
	test('is stopped by maxOutputBytes, its prefix is not parsed, and onError decides the call', async () => {
		// `allow` — the default — keeps the call, and the prefix that would have
		// denied it is discarded rather than half-read.
		const allowed = join(root, 'allow')
		mkdirSync(allowed, { recursive: true })
		const allowFile = floodWorkspace('allow', 'allow')
		const allowFixture = serviceFor(loadFile({ workspace: allowed, file: allowFile }), {
			workspace: allowed,
		})
		const allowTools = toolFixture({ write: () => 'wrote' })
		try {
			const result = await allowFixture.service
				.toolService({ inner: allowTools.service })
				.call('write', { path: 'a.ts' })
			expect(result).toBe('wrote')
			expect(allowTools.calls).toHaveLength(1)
			expect(allowFixture.runs[0]?.outcome).toBe('output_limit')
			expect(allowFixture.runs[0]?.reason).toBe('output limit reached')
			expect(allowFixture.runs[0]?.additionalContext).toBeUndefined()
		} finally {
			await allowFixture.dispose()
		}

		// `deny` turns the same failure into the block, with the failure as its reason.
		const denied = join(root, 'deny')
		mkdirSync(denied, { recursive: true })
		const denyFile = floodWorkspace('deny', 'deny')
		const denyFixture = serviceFor(loadFile({ workspace: denied, file: denyFile }), {
			workspace: denied,
		})
		const denyTools = toolFixture({ write: () => 'wrote' })
		try {
			const service = denyFixture.service.toolService({ inner: denyTools.service })
			await expect(service.call('write', { path: 'a.ts' })).rejects.toThrow(
				'tool "write" was blocked by a PreToolUse hook (PreToolUse[1]): output limit reached',
			)
			expect(denyTools.calls).toHaveLength(0)
			expect(denyFixture.runs[0]?.outcome).toBe('output_limit')
		} finally {
			await denyFixture.dispose()
		}
	})
})
