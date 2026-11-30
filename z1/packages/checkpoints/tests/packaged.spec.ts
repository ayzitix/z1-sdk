/**
 * §F test 17: the packaged-`z1.exe` constraints, asserted against the sources
 * instead of promised in a document.
 *
 * A Node SEA is a single executable: `process.execPath` is that executable, so
 * `-e` does not run a one-liner; it is launched from a shortcut, so the working
 * directory belongs to the launcher; it may be installed under `Program Files`,
 * so nothing may be written beside it; and on Windows without Developer Mode a
 * symbolic link is `EPERM`. Each of those is one string this test forbids, which
 * makes the claim falsifiable — a future edit that adds a helper child fails
 * here rather than in a release.
 *
 * The second half runs a whole capture/rewind cycle after `process.chdir` to a
 * directory that is not the workspace: if anything still depended on the
 * working directory, this is where it would break.
 *
 * @module tests/packaged
 */

import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'

import { cleanup, createEnv, filesUnder, sha256, type FakeTool } from './helpers.js'

afterEach(cleanup)

/** Absolute path of `packages/checkpoints/src`, from this test file. */
const SRC = fileURLToPath(new URL('../src', import.meta.url))

const FORBIDDEN: readonly { text: string; why: string }[] = [
	{ text: 'child_process', why: 'a SEA cannot run a helper child (§E.1)' },
	{ text: 'process.execPath', why: 'in a SEA that path is z1.exe itself (§E.1)' },
	{ text: 'process.cwd()', why: 'a packaged app is launched from anywhere (§E.2)' },
	{ text: 'import.meta.url', why: 'in a SEA that URL is the executable, not a file (§E.5)' },
	{ text: 'symlink(', why: 'links are EPERM without Developer Mode (§E.4)' },
]

test('17 · the package can live inside a single executable', async () => {
	const sources = (await filesUnder(SRC)).filter((path) => path.endsWith('.ts'))
	expect(sources.length).toBeGreaterThan(5)
	for (const file of sources) {
		const text = await readFile(file, 'utf8')
		for (const rule of FORBIDDEN) {
			expect(
				text.includes(rule.text),
				`${file.split(/[\\/]/).slice(-1)[0] ?? file} contains ${rule.text}: ${rule.why}`,
			).toBe(false)
		}
	}

	const env = await createEnv()
	const original = Buffer.from('packaged exe bytes\r\n')
	await env.write('src/app.ts', original)
	const write: FakeTool = {
		name: 'write',
		mutations: (args) => [{ path: String((args as { path: string }).path), op: 'write' }],
		async run(args) {
			await env.write(String((args as { path: string }).path), 'rewritten\n')
			return 'ok'
		},
	}
	const tools = env.tools([write])

	const previous = process.cwd()
	try {
		// Same process, a working directory that has nothing to do with the
		// workspace: every path must still come from the store's own root.
		process.chdir(tmpdir())
		const answer = await tools.call('write', { path: 'src/app.ts', content: 'rewritten\n' })
		expect(String(answer)).toBe('ok')
		const plan = await env.store.plan({ from: 1 })
		expect(plan.ok).toBe(true)
		const report = await env.store.apply(plan)
		expect(report.ok).toBe(true)
	} finally {
		process.chdir(previous)
	}

	expect(sha256(await env.read('src/app.ts'))).toBe(sha256(original))
	// The store is inside the workspace, never beside an executable.
	expect(env.store.root.startsWith(env.workspace)).toBe(true)
	expect(env.store.root.endsWith(join('.z1', 'checkpoints'))).toBe(true)
})
