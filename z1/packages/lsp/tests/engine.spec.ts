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

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import { LSP_GITIGNORE, createLsp, lspLogPath } from '../src/index.js'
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
			// Outside the engine's workspace, and no tsconfig above it: no project
			// judged the file, so the answer is the reason and not an empty problem
			// list. An `ok` with no diagnostics would be a clean bill the engine
			// never earned (§D.4 row 3).
			expect(answer.status).toBe('not-checked')
			if (answer.status !== 'not-checked') return
			expect(answer.reason).toBe('no-project')
			expect(answer).not.toHaveProperty('diagnostics')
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
		// The name is the project root's hash, never one shared `checker.log` (§D.6).
		const log = readFileSync(lspLogPath(workspace, workspace), 'utf8')
		expect(log.startsWith('# z1 lsp ')).toBe(true)
		expect(log).toContain('check src/a.ts 0 diagnostics')
	} finally {
		await engine.dispose()
		await removeWorkspace(workspace)
	}
})

test('the log is named after the project and two projects never interleave', async () => {
	const workspace = await makeWorkspace({
		'a/tsconfig.json': TSCONFIG,
		'a/src/a.ts': 'export const a = 1\n',
		'b/tsconfig.json': TSCONFIG,
		'b/src/b.ts': 'export const b = 2\n',
	})
	const rootOf = (name: string): string => join(workspace, name)
	const engine = createLsp({
		workspace,
		env: { ...FIXTURE_ENV, Z1_LSP_LOG: '1' },
		log: () => undefined,
		typescript: typeScriptDir(),
	})
	try {
		await engine.check({ file: join(rootOf('a'), 'src', 'a.ts') })
		await engine.check({ file: join(rootOf('b'), 'src', 'b.ts') })

		const a = readFileSync(lspLogPath(workspace, rootOf('a')), 'utf8')
		const b = readFileSync(lspLogPath(workspace, rootOf('b')), 'utf8')
		expect(a).toContain('check a/src/a.ts 0 diagnostics')
		expect(a).not.toContain('b/src/b.ts')
		expect(b).toContain('check b/src/b.ts 0 diagnostics')
		expect(b).not.toContain('a/src/a.ts')
		// The header names the project root, so a hash in a directory listing is
		// never an unanswerable question.
		expect(a.split('\n')[0]).toContain(rootOf('a'))
	} finally {
		await engine.dispose()
		await removeWorkspace(workspace)
	}
})

test('a log left by an earlier session is truncated, not appended to', async () => {
	const workspace = await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': 'export const value = 1\n',
	})
	const stale = lspLogPath(workspace, workspace)
	mkdirSync(dirname(stale), { recursive: true })
	writeFileSync(stale, 'x'.repeat(4_000), 'utf8')
	const engine = createLsp({
		workspace,
		env: { ...FIXTURE_ENV, Z1_LSP_LOG: '1' },
		log: () => undefined,
		typescript: typeScriptDir(),
	})
	try {
		await engine.check({ file: join(workspace, 'src', 'a.ts') })
		const log = readFileSync(stale, 'utf8')
		expect(log.startsWith('# z1 lsp ')).toBe(true)
		expect(log).not.toContain('xxxx')
		expect(log).toContain('check src/a.ts 0 diagnostics')
	} finally {
		await engine.dispose()
		await removeWorkspace(workspace)
	}
})

test('the log directory carries its own gitignore, written once', async () => {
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
		const ignore = join(workspace, '.z1', 'lsp', '.gitignore')
		expect(readFileSync(ignore, 'utf8')).toBe(LSP_GITIGNORE)
		// Written once: a rule a person added is theirs, so a later session must
		// find the file there rather than replace it.
		writeFileSync(ignore, 'mine\n', 'utf8')
		await engine.check({ file: join(workspace, 'src', 'a.ts') })
		expect(readFileSync(ignore, 'utf8')).toBe('mine\n')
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
