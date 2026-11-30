/**
 * §F tests 8, 13 and 14: the two things a store must not do with a big
 * workspace — copy a 2 GiB file, or grow without bound.
 *
 * Test 8 is the interesting one: `move` is the only mutation whose cost is
 * independent of the file's size, so it is the case where "record the entry,
 * copy nothing" is not a compromise but the only correct answer. It is asserted
 * with a *sparse* file (2 GiB of size, 0 bytes on disk), which is also the only
 * way this test is cheap.
 *
 * Retention is exercised at a scaled budget: the rule is what matters, and
 * writing 256 MiB per test run would cost more than it proves. The default
 * budget is asserted separately, in the constants test.
 *
 * @module tests/store
 */

import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, rename, stat, truncate, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { KEEP_AT_LEAST, STORE_MAX_BYTES, formatBytes } from '../src/index.js'

import { cleanup, createEnv, filesUnder, manifestOf, type FakeTool } from './helpers.js'

afterEach(cleanup)

const execFileAsync = promisify(execFile)

/** A sparse file of `size` bytes: real size, no blocks. */
async function sparseFile(path: string, size: number): Promise<void> {
	await mkdir(dirname(path), { recursive: true })
	await writeFile(path, '')
	if (process.platform === 'win32') {
		await execFileAsync('fsutil', ['sparse', 'setflag', path]).catch(() => {})
	}
	await truncate(path, size)
}

test('8 · a 2 GiB file is moved, not copied, and the rewind renames it back', async () => {
	const env = await createEnv()
	const size = 2 * 1024 * 1024 * 1024
	await sparseFile(env.path('data/huge.bin'), size)
	const before = await stat(env.path('data/huge.bin'))
	expect(before.size).toBe(size)

	const move: FakeTool = {
		name: 'move',
		mutations: () => [{ path: 'data/huge.bin', op: 'move', to: 'archive/huge.bin' }],
		async run() {
			await mkdir(env.path('archive'), { recursive: true })
			await rename(env.path('data/huge.bin'), env.path('archive/huge.bin'))
			return 'moved data/huge.bin -> archive/huge.bin'
		},
	}

	const tools = env.tools([move])
	await tools.call('move', {})

	const manifest = await manifestOf(env.store, 'session-a', 1)
	const files = manifest['files'] as {
		path: string
		to?: string
		note?: string
		blob: string | null
		detail?: string
		before: { kind: string; size: number; mtimeMs: number }
	}[]
	expect(files).toHaveLength(1)
	expect(files[0]?.note).toBe('entry-only')
	expect(files[0]?.blob).toBeNull()
	expect(files[0]?.to).toBe('archive/huge.bin')
	expect(files[0]?.before.kind).toBe('file')
	expect(files[0]?.before.size).toBe(size)
	expect(files[0]?.detail).toBe('guarded by size and mtime, not a digest')

	// Nothing was copied: no blob exists, and the entry's own bytes are zero.
	expect(await filesUnder(join(env.store.root, 'blobs'))).toEqual([])
	const entries = await env.store.list({ all: true })
	expect(entries[0]?.bytes).toBe(0)
	const index = JSON.parse(await readFile(join(env.store.root, 'index.json'), 'utf8')) as { bytes: number }
	expect(index.bytes).toBe(0)

	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(true)
	expect(plan.rows[0]?.action).toBe('rename')
	expect(plan.rows[0]?.guard).toBe('size-and-mtime')

	const report = await env.store.apply(plan)
	expect(report.ok).toBe(true)
	expect(report.renamed).toEqual(['data/huge.bin'])
	const restored = await stat(env.path('data/huge.bin'))
	expect(restored.size).toBe(size)
	expect(Math.round(restored.mtimeMs)).toBe(Math.round(before.mtimeMs))
	expect(await env.exists('archive/huge.bin')).toBe(false)
})

test('13 · 25 checkpoints in one session leave the newest 20, and their blobs stay', { timeout: 60_000 }, async () => {
	const env = await createEnv()
	const write: FakeTool = {
		name: 'write',
		mutations: (args) => [{ path: String((args as { path: string }).path), op: 'write' }],
		async run(args) {
			const input = args as { path: string; content: string }
			await env.write(input.path, input.content)
			return `wrote ${input.path}`
		},
	}
	const tools = env.tools([write])
	const digests: string[] = []
	for (let index = 1; index <= 25; index += 1) {
		await env.write('notes/diary.txt', `draft ${String(index)}\n`)
		await tools.call('write', { path: 'notes/diary.txt', content: `final ${String(index)}\n` })
		const manifest = await manifestOf(env.store, 'session-a', index)
		const files = manifest['files'] as { blob: string }[]
		digests.push(files[0]?.blob ?? '')
	}

	const entries = await env.store.list({ all: true })
	expect(entries).toHaveLength(20)
	expect(entries.map((entry) => entry.n)).toEqual(
		Array.from({ length: 20 }, (_, index) => 25 - index),
	)
	expect(entries.every((entry) => entry.state === 'committed')).toBe(true)

	const live = (await filesUnder(join(env.store.root, 'blobs'))).map((path) => path.split(/[\\/]/).pop())
	expect(live.sort()).toEqual(digests.slice(5).sort())
	for (const digest of digests.slice(0, 5)) {
		expect(live).not.toContain(digest)
	}
})

test('14 · retention by size evicts oldest-first, stops at the floor, and bytes match a walk', { timeout: 60_000 }, async () => {
	const write = (env: Awaited<ReturnType<typeof createEnv>>): FakeTool => ({
		name: 'write',
		mutations: (args) => [{ path: String((args as { path: string }).path), op: 'write' }],
		async run(args) {
			const input = args as { path: string; content: string }
			await env.write(input.path, input.content)
			return 'ok'
		},
	})

	/** The store's own accounting, compared with the bytes actually on disk. */
	async function accounted(env: Awaited<ReturnType<typeof createEnv>>): Promise<{
		bytes: number
		onDisk: number
		count: number
	}> {
		const index = JSON.parse(await readFile(join(env.store.root, 'index.json'), 'utf8')) as {
			bytes: number
			entries: { kind: string }[]
		}
		let onDisk = 0
		for (const path of await filesUnder(join(env.store.root, 'blobs'))) onDisk += (await stat(path)).size
		return {
			bytes: index.bytes,
			onDisk,
			count: index.entries.filter((entry) => entry.kind === 'checkpoint').length,
		}
	}

	const body = (index: number): string => `${String(index)}`.padStart(6, '0').repeat(5461)
	// 8 checkpoints of ~32 KiB: 256 KiB live, against a 60 KiB budget.
	const budget = 60 * 1024

	const evicting = await createEnv({
		retention: { maxBytes: budget, keepAtLeast: 1, maxTotal: 100, maxPerSession: 100 },
	})
	const evictingTools = evicting.tools([write(evicting)])
	for (let index = 1; index <= 8; index += 1) {
		await evicting.write('big.txt', body(index))
		await evictingTools.call('write', { path: 'big.txt', content: body(index + 100) })
	}
	const unfenced = await accounted(evicting)
	// 60 KiB / 32 KiB leaves one checkpoint: the budget won, not a floor.
	expect(unfenced.count).toBe(1)
	expect(unfenced.bytes).toBe(unfenced.onDisk)
	expect(unfenced.bytes).toBeLessThanOrEqual(budget)
	const survivors = await evicting.store.list({ all: true })
	expect(survivors.map((entry) => entry.n)).toEqual([8])

	const floored = await createEnv({
		retention: { maxBytes: budget, keepAtLeast: KEEP_AT_LEAST, maxTotal: 100, maxPerSession: 100 },
	})
	const flooredTools = floored.tools([write(floored)])
	for (let index = 1; index <= 8; index += 1) {
		await floored.write('big.txt', body(index))
		await flooredTools.call('write', { path: 'big.txt', content: body(index + 100) })
	}
	const fenced = await accounted(floored)
	// The floor stops eviction above the budget: an undo always exists.
	expect(fenced.count).toBe(KEEP_AT_LEAST)
	expect(fenced.bytes).toBe(fenced.onDisk)
	expect(fenced.bytes).toBeGreaterThan(budget)
	const kept = await floored.store.list({ all: true })
	expect(kept.map((entry) => entry.n)).toEqual([8, 7, 6, 5, 4])

	// The retained blobs are exactly the ones the surviving manifests name.
	const referenced = new Set<string>()
	for (const entry of kept) {
		const manifest = await manifestOf(floored.store, 'session-a', entry.n)
		for (const file of manifest['files'] as { blob: string | null }[]) {
			if (file.blob !== null) referenced.add(file.blob)
		}
	}
	const onDisk = (await filesUnder(join(floored.store.root, 'blobs'))).map((path) => path.split(/[\\/]/).pop())
	expect(onDisk.sort()).toEqual([...referenced].sort())
})

test('the caps and the budget line are the documented ones', () => {
	expect(STORE_MAX_BYTES).toBe(256 * 1024 * 1024)
	expect(KEEP_AT_LEAST).toBe(5)
	expect(formatBytes(812)).toBe('812 B')
	expect(formatBytes(412 * 1024)).toBe('412.0 KiB')
	expect(formatBytes(2147483648)).toBe('2.0 GiB')
	// A directory read is not a checkpoint; this keeps the import honest.
	expect(typeof readdir).toBe('function')
})

test('an unindexed directory is garbage: the sweeper removes it and the listing never sees it', async () => {
	const env = await createEnv()
	await env.write('src/app.ts', 'before\n')
	const write: FakeTool = {
		name: 'write',
		mutations: (args) => [{ path: String((args as { path: string }).path), op: 'write' }],
		async run(args) {
			await env.write(String((args as { path: string }).path), 'after\n')
			return 'ok'
		},
	}
	await env.tools([write]).call('write', { path: 'src/app.ts', content: 'after\n' })

	// A complete checkpoint copied beside the indexed one, and a stale staging
	// directory: exactly what a crash between `rename` and the index rewrite
	// leaves behind.
	const { cp, mkdir, utimes } = await import('node:fs/promises')
	await cp(join(env.store.root, 'session-a', '1'), join(env.store.root, 'session-a', '99'), {
		recursive: true,
	})
	await mkdir(join(env.store.root, 'tmp', '99-stale'), { recursive: true })
	await writeFile(join(env.store.root, 'tmp', '99-stale', 'manifest.json'), '{}')
	const stale = new Date(Date.now() - 10 * 60 * 1000)
	await utimes(join(env.store.root, 'tmp', '99-stale'), stale, stale)

	// Invisible before the sweep: the index describes, so 99 is not a checkpoint.
	const before = await env.store.list({ all: true })
	expect(before.map((entry) => entry.n)).toEqual([1])

	await env.store.sweep()
	expect(await env.exists(`.z1/checkpoints/session-a/99`)).toBe(false)
	expect(await env.exists(`.z1/checkpoints/tmp/99-stale`)).toBe(false)
	expect(await env.exists(`.z1/checkpoints/session-a/1/manifest.json`)).toBe(true)

	// No temp file from an atomic rewrite survives either: every one of them was
	// renamed onto its destination.
	const rootNames = await readdir(env.store.root)
	expect(rootNames.filter((name) => name.endsWith('.tmp'))).toEqual([])

	// And the surviving checkpoint still restores.
	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(true)
	expect((await env.store.apply(plan)).ok).toBe(true)
	expect(await env.text('src/app.ts')).toBe('before\n')
})
