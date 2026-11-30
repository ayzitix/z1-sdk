/**
 * The engine seam end to end: a real child, a real compiler, one answer (test 1
 * of §G).
 *
 * The unit under test is {@link DiagnosticsEngine}, so this file asserts what a
 * caller of the seam gets and nothing about the decorator — including the 1-based
 * positions, which are the classic off-by-one this feature cannot afford (§D.1).
 *
 * @module tests/engine
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import { createLsp } from '../src/index.js'
import {
	FIXTURE_ENV,
	TSCONFIG,
	collectLog,
	isAlive,
	makeWorkspace,
	removeWorkspace,
	typeScriptDir,
} from './helpers.js'

// A real compiler child, a real temp workspace and a real program build per
// fixture: a machine running the whole suite in parallel makes one check several
// times slower than it is alone, and the assertion is about bytes, not speed.
vi.setConfig({ testTimeout: 60_000 })

let root: string

beforeAll(async () => {
	root = await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': "const probe: number = 'x'\nexport {}\n",
	})
})

afterAll(async () => {
	await removeWorkspace(root)
})

test('1 · one deliberate type error answers TS2322 with 1-based positions', async () => {
	const log = collectLog()
	const engine = createLsp({ workspace: root, env: FIXTURE_ENV, log: log.log, typescript: typeScriptDir() })
	try {
		// Nothing has been checked, so nothing has been spawned (§D.3).
		expect(engine.status()).toBe('idle')
		expect(engine.workerPid()).toBeUndefined()

		const answer = await engine.check({ file: join(root, 'src', 'a.ts') })
		expect(answer.status).toBe('ok')
		if (answer.status !== 'ok') return
		expect(answer.diagnostics).toEqual([
			{
				line: 1,
				col: 7,
				endLine: 1,
				endCol: 12,
				severity: 'error',
				code: 'TS2322',
				message: "Type 'string' is not assignable to type 'number'.",
			},
		])
		expect(answer.typescript).toMatch(/^\d+\./)
		expect(answer.project).toBe(join(root, 'tsconfig.json'))
		expect(answer.durationMs).toBeGreaterThan(0)
		expect(engine.status()).toBe('ready')
		expect(engine.workerPid()).toBeTypeOf('number')

		// The child is one process for the runtime, not one per check.
		const pid = engine.workerPid()
		expect(pid).toBeDefined()
		await engine.check({ file: join(root, 'src', 'a.ts') })
		expect(engine.workerPid()).toBe(pid)
		// A checker that works says nothing to the person.
		expect(log.lines).toEqual([])
	} finally {
		await engine.dispose()
	}
	// `runtime.close()` is what stops it (§D.3), and the pid is really gone.
	expect(engine.status()).toBe('disabled')
	expect(engine.workerPid()).toBeUndefined()
})

test('the engine answers, and never throws, for a file no project covers', async () => {
	const engine = createLsp({ workspace: root, env: FIXTURE_ENV, log: () => undefined, typescript: typeScriptDir() })
	try {
		const loose = await makeWorkspace({ 'loose.ts': 'export const okay = 1\n' })
		try {
			const answer = await engine.check({ file: join(loose, 'loose.ts') })
			// Outside the engine's workspace, but the child still answers a status.
			expect(['not-checked', 'ok']).toContain(answer.status)
		} finally {
			await removeWorkspace(loose)
		}
	} finally {
		await engine.dispose()
	}
})

test('Z1_LSP=0 disables the engine before anything spawns', async () => {
	const engine = createLsp({ workspace: root, env: { Z1_LSP: '0' }, log: () => undefined })
	try {
		expect(engine.status()).toBe('disabled')
		const answer = await engine.check({ file: join(root, 'src', 'a.ts') })
		expect(answer).toMatchObject({ status: 'unavailable', detail: { reason: 'disabled' } })
		expect(engine.workerPid()).toBeUndefined()
	} finally {
		await engine.dispose()
	}
})

test('a workspace with no typescript answers without spawning, and warns once', async () => {
	const bare = await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': 'export const value = 1\n',
	})
	const log = collectLog()
	const engine = createLsp({ workspace: bare, env: FIXTURE_ENV, log: log.log })
	try {
		const first = await engine.check({ file: join(bare, 'src', 'a.ts') })
		const second = await engine.check({ file: join(bare, 'src', 'a.ts') })
		expect(first).toMatchObject({ status: 'unavailable', detail: { reason: 'no-typescript' } })
		expect(second).toMatchObject({ status: 'unavailable', detail: { reason: 'no-typescript' } })
		expect(engine.workerPid()).toBeUndefined()
		expect(log.lines.filter((line) => line.level === 'warn')).toHaveLength(1)
	} finally {
		await engine.dispose()
		await removeWorkspace(bare)
	}
})

test('Z1_LSP_LOG=1 writes one bounded record of what the checker did', async () => {
	const workspace = await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': 'export const value = 1\n',
	})
	const engine = createLsp({
		workspace,
		env: { ...FIXTURE_ENV, Z1_LSP_LOG: '1' },
		log: () => undefined,
		typescript: typeScriptDir(),
	})
	try {
		await engine.check({ file: join(workspace, 'src', 'a.ts') })
		const log = readFileSync(join(workspace, '.z1', 'lsp', 'checker.log'), 'utf8')
		expect(log.startsWith('# z1 lsp ')).toBe(true)
		expect(log).toContain('check src/a.ts 0 diagnostics')
	} finally {
		await engine.dispose()
		await removeWorkspace(workspace)
	}
})

test('dispose is idempotent and kills the child', async () => {
	const workspace = await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': 'export const value = 1\n',
	})
	const engine = createLsp({ workspace, env: FIXTURE_ENV, log: () => undefined, typescript: typeScriptDir() })
	try {
		await engine.check({ file: join(workspace, 'src', 'a.ts') })
		const pid = engine.workerPid()
		expect(pid).toBeTypeOf('number')
		await engine.dispose()
		await engine.dispose()
		expect(pid === undefined ? false : isAlive(pid)).toBe(false)
	} finally {
		await engine.dispose()
		await removeWorkspace(workspace)
	}
})
