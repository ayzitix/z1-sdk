/**
 * A checker that dies, and one that never answers (tests 16 and 17 of §G).
 *
 * Both use a **stub child** rather than a mock engine, so the real transport, the
 * real handshake and the real deadline are under test: what fails here is the
 * part that actually fails in a user's workspace. The two promises pinned below
 * are the whole point of §D.4 —
 *
 * - a death costs the transcript **one sentence per run**, not one per edit, and
 *   the edit stays successful;
 * - a hang kills the child (its pid is gone when the promise settles), disables
 *   the engine for the session, and does not spend the restart budget on three
 *   more attempts.
 *
 * @module tests/failure
 */

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import { createLsp } from '../src/index.js'
import {
	TSCONFIG,
	callAsTool,
	collectLog,
	fakeTools,
	isAlive,
	makeWorkspace,
	removeWorkspace,
	typeScriptDir,
} from './helpers.js'

// A real compiler child, a real temp workspace and a real program build per
// fixture: a machine running the whole suite in parallel makes one check several
// times slower than it is alone, and the assertion is about bytes, not speed.
vi.setConfig({ testTimeout: 60_000 })

/** A child that reports the missing compiler and exits `3`, like the real one. */
const DIES = [
	"process.stdout.write(JSON.stringify({ fatal: 'no-typescript', message: 'cannot resolve typescript from nowhere' }) + '\\n')",
	'process.exit(3)',
	'',
].join('\n')

/** A child that shakes hands and then never answers, whatever it is asked. */
const HANGS = [
	"process.stdout.write(JSON.stringify({ ready: true, typescript: '0.0.0' }) + '\\n')",
	'process.stdin.resume()',
	'setInterval(() => {}, 1000)',
	'',
].join('\n')

let root: string
let stubDir: string
let dies: string
let hangs: string

beforeAll(async () => {
	root = await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': 'export const a = 1\n',
	})
	stubDir = await makeWorkspace({})
	dies = join(stubDir, 'dies.mjs')
	hangs = join(stubDir, 'hangs.mjs')
	await writeFile(dies, DIES, 'utf8')
	await writeFile(hangs, HANGS, 'utf8')
})

afterAll(async () => {
	await removeWorkspace(root)
	await removeWorkspace(stubDir)
})

test('16 · a dead checker says one sentence at the first edit and nothing at the second', async () => {
	const log = collectLog()
	const engine = createLsp({
		workspace: root,
		env: {},
		log: log.log,
		typescript: typeScriptDir(),
		workerPath: dies,
	})
	try {
		const tools = engine.toolService({ inner: fakeTools(root) })
		const first = await callAsTool(tools, 'edit', {
			path: 'src/a.ts',
			oldText: 'export const a = 1',
			newText: 'export const a = 2',
		})
		expect(first.isError).toBe(false)
		expect(first.text).toBe(
			[
				'edited src/a.ts (1 replacement)',
				'',
				'diagnostics unavailable: the checker exited (code 3); diagnostics are off for the rest of this session.',
			].join('\n'),
		)

		// One warning for the person, naming the child's own last words (§D.5).
		const warnings = log.lines.filter((line) => line.level === 'warn')
		expect(warnings).toHaveLength(1)
		expect(warnings[0]?.message).toContain('the checker exited (code 3) before it was ready')
		expect(warnings[0]?.message).toMatch(/^lsp: /)

		const second = await callAsTool(tools, 'edit', {
			path: 'src/a.ts',
			oldText: 'export const a = 2',
			newText: 'export const a = 3',
		})
		expect(second.isError).toBe(false)
		expect(second.text).toBe('edited src/a.ts (1 replacement)')
		expect(log.lines.filter((line) => line.level === 'warn')).toHaveLength(1)
	} finally {
		await engine.dispose()
	}
})

test('17 · a hang is stopped, answered, and leaves no process behind', async () => {
	const log = collectLog()
	const engine = createLsp({
		workspace: root,
		env: { Z1_LSP_TIMEOUT_MS: '1000' },
		log: log.log,
		typescript: typeScriptDir(),
		workerPath: hangs,
	})
	try {
		const tools = engine.toolService({ inner: fakeTools(root) })
		const pending = callAsTool(tools, 'edit', {
			path: 'src/a.ts',
			oldText: 'export const a = 3',
			newText: 'export const a = 4',
		})

		// The child exists while the check is in flight; keep its pid.
		let pid: number | undefined
		for (let attempt = 0; attempt < 300 && pid === undefined; attempt += 1) {
			pid = engine.workerPid()
			if (pid === undefined) await new Promise((done) => setTimeout(done, 10))
		}

		const { text, isError } = await pending
		expect(isError).toBe(false)
		expect(text).toBe(
			[
				'edited src/a.ts (1 replacement)',
				'',
				'diagnostics unavailable: no answer within 1000 ms; the checker was stopped, and diagnostics are off for the rest of this session.',
			].join('\n'),
		)

		expect(pid).toBeTypeOf('number')
		// The promise settled only after the kill: no process is left behind.
		expect(pid === undefined ? false : isAlive(pid)).toBe(false)
		expect(engine.workerPid()).toBeUndefined()
		expect(engine.status()).toBe('disabled')
		expect(log.lines.filter((line) => line.level === 'warn')).toHaveLength(1)
		expect(log.lines[0]?.message).toBe('lsp: the checker did not answer within 1000 ms and was stopped')
	} finally {
		await engine.dispose()
	}
})

test('the tool explains both failures in one line instead of failing', async () => {
	const engine = createLsp({
		workspace: root,
		env: { Z1_LSP_TIMEOUT_MS: '1000' },
		log: () => undefined,
		typescript: typeScriptDir(),
		workerPath: hangs,
	})
	try {
		const tools = engine.toolService({ inner: fakeTools(root) })
		const { text, isError } = await callAsTool(tools, 'lsp.diagnostics', { file: 'src/a.ts' })
		expect(isError).toBe(false)
		expect(text).toBe(
			'lsp.diagnostics: src/a.ts — unavailable: no answer within 1000 ms; the checker was stopped (restart z1 to try again)',
		)
	} finally {
		await engine.dispose()
	}
})
