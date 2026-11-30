/**
 * §F tests 5–7, 12, 15, 16: the refusals.
 *
 * These are the tests that matter most, because every one of them is a case
 * where writing something would be worse than writing nothing: a hand edit, an
 * interrupted call, a corrupted blob, a store signed by another machine. Each
 * asserts both halves — the refusal *and* that the workspace is byte for byte
 * what it was.
 *
 * @module tests/refusals
 */

import { readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { cleanup, createEnv, manifestOf, sha256, type FakeTool } from './helpers.js'

afterEach(cleanup)

const SESSION = 'session-a'

/** A `write` over one path. */
function writeTool(env: Awaited<ReturnType<typeof createEnv>>): FakeTool {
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

/** One call, two paths: one checkpoint that captured both files. */
function twoFilePatch(env: Awaited<ReturnType<typeof createEnv>>): FakeTool {
	return {
		name: 'apply_patch',
		mutations: () => [
			{ path: 'src/app.ts', op: 'write' },
			{ path: 'src/util.ts', op: 'write' },
		],
		async run() {
			await env.write('src/app.ts', 'version 2\n')
			await env.write('src/util.ts', 'util 2\n')
			return 'patched 2 files'
		},
	}
}

async function twoFiles(env: Awaited<ReturnType<typeof createEnv>>): Promise<void> {
	await env.write('src/app.ts', 'version 1\r\n')
	await env.write('src/util.ts', 'util 1\n')
	const tools = env.tools([twoFilePatch(env)])
	await tools.call('apply_patch', { patch: 'x' })
}

test('5 · a hand edit blocks the rewind and nothing is written', async () => {
	const env = await createEnv()
	await twoFiles(env)

	const handEdited = Buffer.from('I edited this by hand\n')
	await env.write('src/app.ts', handEdited)
	const statsBefore = await stat(env.path('src/app.ts'))

	const plan = await env.store.plan({})
	expect(plan.ok).toBe(false)
	expect(plan.refusal?.message).toBe('rewind · checkpoint 1 · nothing was changed')
	const row = plan.unsafe.find((candidate) => candidate.path === 'src/app.ts')
	expect(row?.verdict).toBe('modified')
	expect(row?.reason).toMatch(/modified since checkpoint 1 \(sha256 [0-9a-f]{8}, expected [0-9a-f]{8}\)/)
	expect(plan.refusal?.hints.join(' ')).toContain('--keep-modified')
	expect(plan.refusal?.hints.join(' ')).toContain('--force')

	const report = await env.store.apply(plan)
	expect(report.ok).toBe(false)
	expect(report.restored).toEqual([])

	const after = await env.read('src/app.ts')
	expect(sha256(after)).toBe(sha256(handEdited))
	const statsAfter = await stat(env.path('src/app.ts'))
	expect(statsAfter.mtimeMs).toBe(statsBefore.mtimeMs)
	// The untouched file was not written either: all or nothing.
	expect(await env.text('src/util.ts')).toBe('util 2\n')
})

test('6 · --keep-modified restores the rest and leaves the hand edit alone', async () => {
	const env = await createEnv()
	await twoFiles(env)
	const handEdited = Buffer.from('hand edit\n')
	await env.write('src/app.ts', handEdited)

	const plan = await env.store.plan({ mode: 'keep-modified' })
	expect(plan.ok).toBe(true)
	expect(plan.unsafe).toEqual([])
	const report = await env.store.apply(plan)
	expect(report.ok).toBe(true)
	expect(report.restored).toEqual(['src/util.ts'])
	expect(report.skipped.map((row) => row.path)).toEqual(['src/app.ts'])

	expect(await env.text('src/util.ts')).toBe('util 1\n')
	expect(sha256(await env.read('src/app.ts'))).toBe(sha256(handEdited))
})

test('7 · --force overwrites the hand edit with the checkpointed bytes', async () => {
	const env = await createEnv()
	await twoFiles(env)
	await env.write('src/app.ts', Buffer.from('hand edit\n'))

	const plan = await env.store.plan({ mode: 'force' })
	expect(plan.ok).toBe(true)
	expect(plan.rows.find((row) => row.path === 'src/app.ts')?.forced).toBe(true)
	const report = await env.store.apply(plan)
	expect(report.ok).toBe(true)
	expect(report.forced).toContain('src/app.ts')
	expect(report.skipped).toEqual([])

	expect(await env.text('src/app.ts')).toBe('version 1\r\n')
	expect(await env.text('src/util.ts')).toBe('util 1\n')
})

test('12 · a call that died mid-write leaves an entry the rewind refuses', async () => {
	const env = await createEnv()
	await env.write('src/app.ts', 'before the crash\n')

	// The call captured its before-images and then died: the manifest stays
	// `open`, with no after-image to compare against.
	const receipt = await env.store.capture({
		tool: 'write',
		session: SESSION,
		runId: 'run-1',
		owner: 'main',
		turn: 0,
		mutations: [
			{ path: 'src/app.ts', op: 'write' },
			{ path: 'src/half.ts', op: 'write' },
		],
	})
	expect(receipt.n).toBe(1)

	// Half a write of the new file, and a truncated edit of the existing one.
	await env.write('src/half.ts', 'half of a fi')
	await env.write('src/app.ts', 'before the c')

	const manifest = await manifestOf(env.store, SESSION, 1)
	expect(manifest['state']).toBe('open')
	const files = manifest['files'] as { path: string; after: unknown }[]
	expect(files.map((file) => file.after)).toEqual([null, null])

	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(false)
	const blocked = plan.unsafe.find((row) => row.path === 'src/half.ts')
	expect(blocked?.verdict).toBe('unverifiable')
	expect(blocked?.reason).toContain('never finished')
	expect(plan.refusal?.message).toBe('rewind · checkpoint 1 · nothing was changed')

	const report = await env.store.apply(plan)
	expect(report.ok).toBe(false)
	// The half-written file is still there: deleting it would be a guess.
	expect(await env.text('src/half.ts')).toBe('half of a fi')
	expect(await env.text('src/app.ts')).toBe('before the c')

	// With `--force` the person takes the guess: the before-image comes back and
	// the file the dead call created is removed.
	const forced = await env.store.plan({ from: 1, mode: 'force' })
	expect(forced.ok).toBe(true)
	const forcedReport = await env.store.apply(forced)
	expect(forcedReport.ok).toBe(true)
	expect(await env.text('src/app.ts')).toBe('before the crash\n')
	expect(await env.exists('src/half.ts')).toBe(false)
})

test('15 · a corrupted blob refuses with E_BLOB and touches nothing', async () => {
	const env = await createEnv()
	await env.write('src/app.ts', 'the recorded bytes\n')
	const tools = env.tools([writeTool(env)])
	await tools.call('write', { path: 'src/app.ts', content: 'the new bytes\n' })

	const digest = sha256('the recorded bytes\n')
	const blobFile = join(env.store.root, 'blobs', digest.slice(0, 2), digest)
	const original = await readFile(blobFile)
	const flipped = Buffer.from(original)
	flipped[0] = flipped[0] === 0x74 ? 0x75 : 0x74
	await writeFile(blobFile, flipped)

	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(true)
	const report = await env.store.apply(plan)
	expect(report.ok).toBe(false)
	expect(report.refusal?.code).toBe('E_BLOB')
	const shown = report.refusal?.hints.join(' ') ?? ''
	expect(shown).toContain(digest.slice(0, 12))
	expect(shown).toMatch(/hashes to [0-9a-f]{12}/)
	expect(await env.text('src/app.ts')).toBe('the new bytes\n')
})

test('16 · a manifest signed with another key is listed unverified and refused', async () => {
	const env = await createEnv()
	await env.write('src/app.ts', 'written on this machine\n')
	const tools = env.tools([writeTool(env)])
	await tools.call('write', { path: 'src/app.ts', content: 'changed\n' })

	// Another key: exactly what a store shipped inside a cloned repository sees.
	const foreign = env.storeFor({ keyPath: join(env.root, 'other.key') })
	const entries = await foreign.list({ all: true })
	expect(entries.some((entry) => entry.unverified === true)).toBe(true)

	const plan = await foreign.plan({ from: 1 })
	expect(plan.ok).toBe(false)
	expect(plan.refusal?.code).toBe('E_UNVERIFIED')
	expect(plan.refusal?.message).toContain('not signed by this machine')

	const report = await foreign.apply(plan)
	expect(report.ok).toBe(false)
	expect(await env.text('src/app.ts')).toBe('changed\n')

	// The original machine can still read and undo its own work.
	const mine = env.storeFor({})
	const minePlan = await mine.plan({ from: 1 })
	expect(minePlan.ok).toBe(true)
	const mineReport = await mine.apply(minePlan)
	expect(mineReport.ok).toBe(true)
	expect(await env.text('src/app.ts')).toBe('written on this machine\n')
})

test('an entry with no manifest on disk is unreadable, not empty', async () => {
	const env = await createEnv()
	await env.write('src/app.ts', 'x\n')
	const tools = env.tools([writeTool(env)])
	await tools.call('write', { path: 'src/app.ts', content: 'y\n' })

	await unlink(join(env.store.root, SESSION, '1', 'manifest.json'))
	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(false)
	expect(plan.refusal?.code).toBe('E_UNREADABLE')
	expect(await env.text('src/app.ts')).toBe('y\n')
})
