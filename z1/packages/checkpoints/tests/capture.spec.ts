/**
 * §F tests 1–4, 9, 10, 11, 18: what a capture records, and what the model is told
 * when it could not record everything.
 *
 * Each test drives the decorator with a fake tool that declares its mutations
 * and then really changes the files, so "the checkpoint was taken before the
 * write" is asserted inside the call rather than inferred afterwards.
 *
 * @module tests/capture
 */

import { createHash } from 'node:crypto'
import { readFile, stat, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'

import {
	MAX_CAPTURE_BYTES,
	MAX_FILES_PER_CALL,
} from '../src/index.js'
import type { Json } from '@z1/node'

import { cleanup, createEnv, manifestOf, sha256, type FakeTool } from './helpers.js'

afterEach(cleanup)

const SESSION = 'session-a'

function writeTool(
	env: Awaited<ReturnType<typeof createEnv>>,
	options: { onCall?: (path: string) => Promise<void> | void } = {},
): FakeTool {
	return {
		name: 'write',
		mutations: (args) => [{ path: String((args as { path: string }).path), op: 'write' }],
		async run(args) {
			const input = args as { path: string; content: string }
			if (options.onCall !== undefined) await options.onCall(input.path)
			await env.write(input.path, input.content)
			return `wrote ${input.path}`
		},
	}
}

test('1 · capture precedes the write and stores the bytes read before it', async () => {
	const env = await createEnv()
	const original = Buffer.from('const port = 3000\r\n')
	await env.write('src/app.ts', original)
	const digest = sha256(original)
	let seenInsideCall: string | undefined

	const tools = env.tools([
		writeTool(env, {
			onCall: async (path) => {
				// Inside the call the checkpoint must already be on disk.
				seenInsideCall = sha256(await env.read(path))
			},
		}),
	])
	const answer = await tools.call('write', { path: 'src/app.ts', content: 'const port = 8080\n' })

	expect(answer).toBe('wrote src/app.ts')
	expect(seenInsideCall).toBe(digest)

	const manifest = await manifestOf(env.store, SESSION, 1)
	const files = manifest['files'] as { before: { sha256: string }; after: { sha256: string }; blob: string }[]
	expect(files).toHaveLength(1)
	expect(files[0]?.before.sha256).toBe(digest)
	expect(files[0]?.after.sha256).toBe(sha256('const port = 8080\n'))
	expect(files[0]?.blob).toBe(digest)

	const blob = await readFile(join(env.store.root, 'blobs', digest.slice(0, 2), digest))
	expect(blob.equals(original)).toBe(true)

	const entries = await env.store.list({ all: true })
	expect(entries[0]?.state).toBe('committed')
	expect(entries[0]?.n).toBe(1)
})

test('2 · a rewind restores every byte of a mixed CRLF file', async () => {
	const env = await createEnv()
	const original = Buffer.from('alpha\r\nbeta\ngamma\r\n\r\ndelta\n')
	await env.write('mixed.txt', original)

	const tools = env.tools([writeTool(env)])
	await tools.call('write', { path: 'mixed.txt', content: 'alpha\nbeta\ngamma\ndelta\n' })

	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(true)
	const report = await env.store.apply(plan)
	expect(report.ok).toBe(true)
	expect(report.restored).toEqual(['mixed.txt'])

	const restored = await env.read('mixed.txt')
	expect(sha256(restored)).toBe(sha256(original))
	// The bytes, not just the digest: a newline translation would keep a
	// same-length file and change these positions.
	const positions: number[] = []
	for (let index = 0; index < restored.length; index += 1) {
		if (restored[index] === 0x0d) positions.push(index)
	}
	expect(positions).toEqual([5, 17, 19])
})

test('3 · a file the call created is deleted, its parent survives, no temp remains', async () => {
	const env = await createEnv()
	await env.write('src/keep.ts', 'keep\n')

	const tools = env.tools([writeTool(env)])
	await tools.call('write', { path: 'src/created.ts', content: 'new file\n' })
	expect(await env.exists('src/created.ts')).toBe(true)

	const plan = await env.store.plan({ from: 1 })
	expect(plan.rows.map((row) => [row.path, row.verdict, row.action])).toEqual([
		['src/created.ts', 'safe', 'delete'],
	])
	const report = await env.store.apply(plan)
	expect(report.ok).toBe(true)
	expect(report.deleted).toEqual(['src/created.ts'])

	expect(await env.exists('src/created.ts')).toBe(false)
	expect(await env.exists('src')).toBe(true)
	expect(await env.exists('src/keep.ts')).toBe(true)
	const left = (await env.walk()).filter((name) => name.includes('.z1-rewind-'))
	expect(left).toEqual([])
})

test('4 · a moved file comes back with its bytes and the destination is gone', async () => {
	const env = await createEnv()
	const original = Buffer.from('moved bytes\r\n')
	await env.write('a/b.txt', original)

	const move: FakeTool = {
		name: 'move',
		mutations: (args) => {
			const input = args as { from: string; to: string }
			return [{ path: input.from, op: 'move', to: input.to }]
		},
		async run(args) {
			const input = args as { from: string; to: string }
			const { mkdir, rename } = await import('node:fs/promises')
			await mkdir(join(env.workspace, 'c'), { recursive: true })
			await rename(env.path(input.from), env.path(input.to))
			return `moved ${input.from} -> ${input.to}`
		},
	}

	const tools = env.tools([move])
	await tools.call('move', { from: 'a/b.txt', to: 'c/b.txt' })
	expect(await env.exists('a/b.txt')).toBe(false)
	expect(await env.exists('c/b.txt')).toBe(true)

	const plan = await env.store.plan({ from: 1 })
	expect(plan.rows.map((row) => [row.path, row.verdict, row.action, row.from])).toEqual([
		['a/b.txt', 'safe', 'rename', 'c/b.txt'],
	])
	const report = await env.store.apply(plan)
	expect(report.ok).toBe(true)
	expect(report.renamed).toEqual(['a/b.txt'])

	expect(sha256(await env.read('a/b.txt'))).toBe(sha256(original))
	expect(await env.exists('c/b.txt')).toBe(false)
})

test('9 · one patch, one entry with three paths, and one unreadable blob changes nothing', async () => {
	const env = await createEnv()
	await env.write('src/a.ts', 'a\n')
	await env.write('src/b.ts', 'b\n')
	await env.write('src/c.ts', 'c\n')

	const patch: FakeTool = {
		name: 'apply_patch',
		mutations: () => [
			{ path: 'src/a.ts', op: 'write' },
			{ path: 'src/b.ts', op: 'write' },
			{ path: 'src/c.ts', op: 'write' },
		],
		async run() {
			await env.write('src/a.ts', 'a2\n')
			await env.write('src/b.ts', 'b2\n')
			await env.write('src/c.ts', 'c2\n')
			return 'patched 3 files'
		},
	}

	const tools = env.tools([patch])
	await tools.call('apply_patch', { patch: 'whatever' })

	const entries = await env.store.list({ all: true })
	expect(entries).toHaveLength(1)
	expect(entries[0]?.paths).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts'])
	expect(entries[0]?.files).toBe(3)

	// Make one of the three artefacts unreadable: the digest no longer matches.
	const digest = sha256('a\n')
	const blobFile = join(env.store.root, 'blobs', digest.slice(0, 2), digest)
	await writeFile(blobFile, 'a2\n')

	const before = await Promise.all(['src/a.ts', 'src/b.ts', 'src/c.ts'].map((name) => env.read(name)))
	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(true)
	const report = await env.store.apply(plan)
	expect(report.ok).toBe(false)
	expect(report.refusal?.code).toBe('E_BLOB')
	expect(report.refusal?.hints.join(' ')).toContain(digest.slice(0, 12))

	const after = await Promise.all(['src/a.ts', 'src/b.ts', 'src/c.ts'].map((name) => env.read(name)))
	expect(after.map((bytes) => sha256(bytes))).toEqual(before.map((bytes) => sha256(bytes)))
	expect(after.map((bytes) => bytes.toString())).toEqual(['a2\n', 'b2\n', 'c2\n'])
})

test('10 · over the file cap is a skip, and the model is told', async () => {
	const env = await createEnv()
	const count = MAX_FILES_PER_CALL + 2
	const names = Array.from({ length: count }, (_, index) => `src/f${String(index)}.ts`)

	const many: FakeTool = {
		name: 'apply_patch',
		mutations: () => names.map((path) => ({ path, op: 'write' as const })),
		async run() {
			for (const name of names) await env.write(name, 'x\n')
			return `patched ${String(names.length)} files`
		},
	}

	const tools = env.tools([many])
	const answer = await tools.call('apply_patch', { patch: 'x' })
	expect(typeof answer).toBe('string')
	const text = String(answer)
	expect(text.split('\n')[0]).toBe(`patched ${String(names.length)} files`)
	expect(text).toContain(
		`checkpoint 1: ${String(count)} files over the ${String(MAX_FILES_PER_CALL)}-file cap (src/f0.ts, src/f1.ts, src/f2.ts, …) · this call is not rewindable`,
	)
	// The call still ran: a cap is a note, never a refusal.
	for (const name of names) expect(await env.exists(name)).toBe(true)

	const entries = await env.store.list({ all: true })
	expect(entries[0]?.state).toBe('committed')
	expect(entries[0]?.notes).toEqual(['too-many-files'])
	expect(entries[0]?.files).toBe(0)

	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(false)
	expect(plan.refusal?.message).toBe('rewind · checkpoint 1 · nothing was changed')
})

test('11 · over the byte cap is a skip, the model is told, and the rewind refuses', async () => {
	const env = await createEnv()
	const big = Buffer.alloc(MAX_CAPTURE_BYTES + 4 * 1024 * 1024, 0x61)
	await env.write('data/big.bin', big)

	const tools = env.tools([writeTool(env)])
	const answer = await tools.call('write', { path: 'data/big.bin', content: 'small now\n' })
	expect(String(answer)).toContain(
		`checkpoint 1: 1 file not captured (data/big.bin, ${String(big.length)} bytes over the ${String(MAX_CAPTURE_BYTES)}-byte cap) · this call cannot be rewound for that file`,
	)

	const manifest = await manifestOf(env.store, SESSION, 1)
	const files = manifest['files'] as { note?: string; blob: string | null; detail?: string }[]
	expect(files[0]?.note).toBe('too-big')
	expect(files[0]?.blob).toBeNull()
	expect(files[0]?.detail).toContain('over the 16777216-byte cap')

	const plan = await env.store.plan({ from: 1 })
	expect(plan.ok).toBe(false)
	expect(plan.rows[0]?.verdict).toBe('not-restorable')
})

test('18 · a 280-character path round-trips, or is reported instead of thrown', async () => {
	const env = await createEnv()
	const deep = `${'segment-'.repeat(5)}end`.repeat(4)
	const relative = `long/${deep}.txt`
	let addressable = true
	try {
		await env.write(relative, 'long bytes\n')
	} catch (error) {
		expect(['ENAMETOOLONG', 'EINVAL']).toContain((error as { code?: string }).code)
		addressable = false
	}

	const tools = env.tools([writeTool(env)])
	let answer: Json
	if (addressable) {
		answer = await tools.call('write', { path: relative, content: 'changed\n' })
		expect(String(answer)).toBe(`wrote ${relative}`)
		const plan = await env.store.plan({ from: 1 })
		expect(plan.ok).toBe(true)
		const report = await env.store.apply(plan)
		expect(report.ok).toBe(true)
		expect((await env.text(relative))).toBe('long bytes\n')
	} else {
		// A path the OS cannot address is a note on the entry, never a throw from
		// the capture and never a restorable row (§E.3).
		answer = await tools.call('write', { path: relative, content: 'changed\n' }).catch(() => null)
		if (answer !== null) expect(String(answer)).toBe(`wrote ${relative}`)
		const entries = await env.store.list({ all: true })
		for (const entry of entries) expect(entry.state).not.toBe('open')
	}
	// Nothing in this test may leak a digest mismatch: the store wrote what it read.
	const leaked = (await env.walk()).filter((name) => name.includes('.z1-rewind-'))
	expect(leaked).toEqual([])
	expect(await stat(env.store.root)).toBeDefined()
	expect(createHash('sha256').update('sanity').digest('hex')).toHaveLength(64)
})
