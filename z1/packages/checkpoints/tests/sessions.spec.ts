/**
 * §F test 19: two sessions in one workspace, and an index rebuilt from the
 * manifests after it is deleted by hand.
 *
 * The first half is the one refusal a person meets without asking for it: the
 * no-argument form must never reach another chat's work, and the refusal has to
 * name both sessions *and* the exact command that would work — otherwise the
 * answer to "undo" is a puzzle.
 *
 * The second half proves the recovery rule from §B.9 in the only way that
 * matters: the index is deleted, the listing is asked, and the numbers come back
 * the same while the damaged file is quarantined rather than parsed.
 *
 * @module tests/sessions
 */

import { readFile, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { withCheckpoints } from '../src/index.js'

import { cleanup, createEnv, fakeService, filesUnder, type FakeTool } from './helpers.js'

afterEach(cleanup)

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

test('19 · bare rewind refuses another session, an explicit one works, and a lost index rebuilds', async () => {
	const env = await createEnv({ session: 'session-b' })
	await env.write('b.txt', 'b before\n')
	const toolsB = env.tools([writeTool(env)])
	const b = await toolsB.call('write', { path: 'b.txt', content: 'b after\n' })
	expect(String(b)).toBe('wrote b.txt')

	const storeA = env.storeFor({ session: 'session-a' })
	const toolsA = withCheckpoints(fakeService([writeTool(env)]), {
		store: storeA,
		scope: () => ({ session: 'session-a', runId: 'run-a', owner: 'main', turn: 0 }),
	})
	await env.write('a.txt', 'a before\n')
	await toolsA.call('write', { path: 'a.txt', content: 'a after\n' })

	// `n` is workspace-wide, so "the newest checkpoint" is unambiguous — and it is
	// session A's, while this store serves session B.
	const bare = await env.store.plan()
	expect(bare.ok).toBe(false)
	expect(bare.refusal?.message).toBe(
		'rewind · the newest checkpoint (2) belongs to session "session-a", not this one ("session-b")',
	)
	expect(bare.refusal?.hints).toEqual(['z1 rewind 2 --session session-a   restore it anyway'])
	// Nothing was written while it refused.
	expect(await env.text('a.txt')).toBe('a after\n')
	expect(await env.text('b.txt')).toBe('b after\n')

	// An explicit number plus an explicit session is an explicit act.
	const explicit = await env.store.plan({ from: 2, session: 'session-a' })
	expect(explicit.ok).toBe(true)
	expect(explicit.entries).toEqual([2])
	const report = await env.store.apply(explicit)
	expect(report.ok).toBe(true)
	expect(await env.text('a.txt')).toBe('a before\n')
	expect(await env.text('b.txt')).toBe('b after\n')

	// A deleted index is rebuilt from the manifests: the numbers are the same,
	// and the old document is quarantined instead of being trusted or parsed.
	await unlink(join(env.store.root, 'index.json'))
	const rebuilt = await env.store.list({ all: true })
	expect(rebuilt.map((entry) => entry.n).sort((left, right) => left - right)).toEqual([1, 2])
	const names = await readdir(env.store.root)
	expect(names.some((name) => name.startsWith('index.corrupt-') && name.endsWith('.json'))).toBe(true)

	const index = JSON.parse(await readFile(join(env.store.root, 'index.json'), 'utf8')) as {
		bytes: number
		next: number
	}
	let onDisk = 0
	for (const path of await filesUnder(join(env.store.root, 'blobs'))) {
		const { stat } = await import('node:fs/promises')
		onDisk += (await stat(path)).size
	}
	expect(index.bytes).toBe(onDisk)
	// `next` only ever grows: the rebuild cannot hand out a number twice.
	expect(index.next).toBeGreaterThanOrEqual(3)
})
