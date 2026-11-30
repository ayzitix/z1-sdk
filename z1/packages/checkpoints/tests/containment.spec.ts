/**
 * Containment where the bytes land: a signed manifest is not a containment
 * proof, so a rewind re-resolves every path before it writes.
 *
 * The signature says where the bytes were *captured*; it cannot say what the
 * tree looks like when the rewind runs. Two tests, one for each half of that
 * gap, and both are the case a review found:
 *
 * - a manifest row naming `../../outside.txt`, which this build could never
 *   have recorded — re-signed with the store's own key, so the hole is not a
 *   forgery but a valid manifest the restore never re-checked;
 * - `proj` replaced by a junction to a directory outside the workspace *after*
 *   the checkpoint, holding bytes that match the recorded after-image. That row
 *   classifies as `safe`, so nothing but a containment check made at restore
 *   time can tell it from the ordinary case — no flag is needed to reach it.
 *
 * Both must refuse with `E_FORBIDDEN` and leave the outside bytes alone. The
 * third test is the control: an ordinary row still restores byte for byte, so
 * the guard is not a wall in front of every rewind.
 *
 * @module tests/containment
 */

import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { loadSigner, manifestDirectory, writeManifest, type CheckpointManifest } from '../src/index.js'

import { cleanup, createEnv, type Env, type FakeTool } from './helpers.js'

afterEach(cleanup)

/** A `write` over one path: the tool every case here checkpoints. */
function writeTool(env: Env): FakeTool {
	return {
		name: 'write',
		mutations: (args) => [{ path: String((args as { path: string }).path), op: 'write' }],
		async run(args) {
			const input = args as { path: string; content: string }
			await env.write(input.path, input.content)
			return `wrote ${input.path}`
		},
	}
}

/** `true` when the name exists: a refusal is judged on what is not on disk. */
async function present(path: string): Promise<boolean> {
	try {
		await stat(path)
		return true
	} catch {
		return false
	}
}

test('a manifest row with a `..` segment refuses and writes nothing outside', async () => {
	// `nest/ws` puts `../../outside.txt` inside this test's own temp root: the
	// case that fails must not leave a file in the real temp directory.
	const env = await createEnv({ workspaceName: 'nest/ws' })
	await env.write('notes.md', 'version 1\n')
	const tools = env.tools([writeTool(env)])
	await tools.call('write', { path: 'notes.md', content: 'version 2\n' })

	const directory = manifestDirectory(env.store.root, 'session-a', 1)
	const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as CheckpointManifest
	for (const file of manifest.files) {
		if (file.path === 'notes.md') file.path = '../../outside.txt'
	}
	await writeManifest(directory, manifest, await loadSigner({ Z1_CHECKPOINT_KEY: env.keyPath }))

	const plan = await env.store.plan({ from: 1, mode: 'force' })
	expect(plan.ok).toBe(false)
	expect(plan.refusal?.code).toBe('E_FORBIDDEN')
	expect(plan.refusal?.hints.join(' ')).toContain('../../outside.txt')

	const report = await env.store.apply(plan)
	expect(report.ok).toBe(false)
	expect(report.restored).toEqual([])
	expect(await present(join(env.root, 'outside.txt'))).toBe(false)
	// All or nothing: the row the manifest still names correctly was not touched.
	expect(await env.text('notes.md')).toBe('version 2\n')
})

test('a directory replaced by a junction after capture refuses and writes nothing outside', async () => {
	const env = await createEnv()
	await env.write('proj/key.txt', 'original\n')
	const tools = env.tools([writeTool(env)])
	await tools.call('write', { path: 'proj/key.txt', content: 'rewritten\n' })

	// The attack: the junction leads to bytes matching the recorded after-image,
	// so the plan's own drift check calls the row `safe` and `--force` is not
	// needed to reach a write outside the workspace.
	const outside = join(env.root, 'outside')
	await mkdir(outside, { recursive: true })
	await writeFile(join(outside, 'key.txt'), 'rewritten\n')
	await rm(env.path('proj'), { recursive: true, force: true })
	await symlink(outside, env.path('proj'), 'junction')

	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(false)
	expect(plan.refusal?.code).toBe('E_FORBIDDEN')
	expect(plan.refusal?.hints.join(' ')).toContain('proj/key.txt')

	const report = await env.store.apply(plan)
	expect(report.ok).toBe(false)
	expect(report.restored).toEqual([])
	expect(await readFile(join(outside, 'key.txt'), 'utf8')).toBe('rewritten\n')
})

test('an ordinary row still restores byte for byte', async () => {
	const env = await createEnv()
	const original = 'version 1\r\nsecond line\n'
	await env.write('src/app.ts', original)
	const tools = env.tools([writeTool(env)])
	await tools.call('write', { path: 'src/app.ts', content: 'version 2\n' })

	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(true)
	const report = await env.store.apply(plan)
	expect(report.ok).toBe(true)
	expect(report.restored).toEqual(['src/app.ts'])
	expect(await env.text('src/app.ts')).toBe(original)
})
