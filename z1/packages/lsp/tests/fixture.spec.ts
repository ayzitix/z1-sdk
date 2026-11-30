/**
 * The append path over a fake inner tool service: what a model reads after a
 * mutation (tests 2, 3, 5, 6, 7, 8, 9, 10 and 11 of §G).
 *
 * The fake writes real bytes and answers `z1-tools`' exact result strings, so the
 * decorator is driven exactly as the module's own service would drive it. Every
 * test below is about one promise:
 *
 * - the block appears in the edit that introduced the error (§B.5 shape 1);
 * - it is **absent** when there is nothing true to say — a clean file, a
 *   `no change`, a non-TypeScript file, a failed call (§B.4 rules 1–4);
 * - the baseline is per run, so the second edit of the same file says what
 *   moved and never repeats five hundred lines (§B.5 shapes 3 and 4).
 *
 * @module tests/fixture
 */

import { join } from 'node:path'

import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import { createLsp, type LspEngine } from '../src/index.js'
import {
	FIXTURE_ENV,
	TSCONFIG,
	callAsTool,
	collectLog,
	fakeTools,
	makeWorkspace,
	removeWorkspace,
	writeFiles,
	typeScriptDir,
} from './helpers.js'

// A real compiler child, a real temp workspace and a real program build per
// fixture: a machine running the whole suite in parallel makes one check several
// times slower than it is alone, and the assertion is about bytes, not speed.
vi.setConfig({ testTimeout: 60_000 })

let root: string
let engine: LspEngine
let log: ReturnType<typeof collectLog>

beforeAll(async () => {
	root = await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': 'export const value = 1\n',
		'src/b.ts': 'export const other = 2\n',
		'src/c.ts': 'export const third = 3\n',
		'README.md': '# fixture\n',
	})
	log = collectLog()
	engine = createLsp({ workspace: root, env: FIXTURE_ENV, log: log.log, typescript: typeScriptDir() })
})

afterAll(async () => {
	await engine.dispose()
	await removeWorkspace(root)
})

/** One run's tool service: a fresh baseline, the same engine (§B.1). */
function run(): ReturnType<typeof fakeTools> {
	return fakeTools(root)
}

test('2 · the edit that introduces a type error carries the diagnostic', async () => {
	await writeFiles(root, { 'src/a.ts': 'export const value = 1\n' })
	const tools = engine.toolService({ inner: run() })

	const { text, isError } = await callAsTool(tools, 'edit', {
		path: 'src/a.ts',
		oldText: 'export const value = 1',
		newText: "const probe: number = 'x'\nexport {}",
	})

	expect(isError).toBe(false)
	expect(text).toBe(
		[
			'edited src/a.ts (1 replacement)',
			'',
			'diagnostics: 1 in src/a.ts (1 error)',
			"✖ 1:7 TS2322 Type 'string' is not assignable to type 'number'.",
		].join('\n'),
	)
})

test('3 · a clean edit returns exactly the module string', async () => {
	await writeFiles(root, { 'src/clean.ts': 'const total = 1\nexport const b = total + 1\n' })
	const tools = engine.toolService({ inner: run() })

	const { text } = await callAsTool(tools, 'edit', {
		path: 'src/clean.ts',
		oldText: 'const total = 1\nexport const b = total + 1',
		newText: 'const amount = 1\nexport const b = amount + 1',
	})

	expect(text).toBe('edited src/clean.ts (1 replacement)')
})

test('4 · a workspace with no compiler appends nothing and warns once', async () => {
	// No `typescript` option and no `node_modules` above it: the preflight answers
	// before anything spawns, the model reads the module's own string, and the
	// person reads one line (§D.4 row 1).
	const bare = await makeWorkspace({ 'src/a.ts': 'export const value = 1\n'
	})
	const bareLog = collectLog()
	const noCompiler = createLsp({ workspace: bare, env: FIXTURE_ENV, log: bareLog.log })
	try {
		const tools = noCompiler.toolService({ inner: fakeTools(bare) })
		const { text, isError } = await callAsTool(tools, 'edit', {
			path: 'src/a.ts',
			oldText: 'export const value = 1',
			newText: 'export const value = 2',
		})
		expect(isError).toBe(false)
		expect(text).toBe('edited src/a.ts (1 replacement)')
		const warnings = bareLog.lines.filter((line) => line.level === 'warn')
		expect(warnings).toHaveLength(1)
		expect(warnings[0]?.message).toContain('node_modules/typescript')
		expect(noCompiler.workerPid()).toBeUndefined()
	} finally {
		await noCompiler.dispose()
		await removeWorkspace(bare)
	}
})

test('5 · five hundred errors become twenty lines, a footer and an honest header', async () => {
	const body = Array.from(
		{ length: 500 },
		(_value, index) => `export const v${String(index)}: number = 'x'`,
	).join('\n')
	await writeFiles(root, { 'src/many.ts': `// header\n${body}\n` })
	const tools = engine.toolService({ inner: run() })

	const { text } = await callAsTool(tools, 'edit', {
		path: 'src/many.ts',
		oldText: '// header',
		newText: '// header, edited',
	})

	const block = text.slice('edited src/many.ts (1 replacement)\n\n'.length)
	const lines = block.split('\n')
	expect(text.startsWith('edited src/many.ts (1 replacement)\n\n')).toBe(true)
	expect(lines[0]).toBe('diagnostics: 500 in src/many.ts (500 errors)')
	const listed = lines.slice(1, -1)
	expect(listed.length).toBeLessThanOrEqual(20)
	expect(listed.every((line) => line.startsWith('✖ '))).toBe(true)
	expect(lines.at(-1)).toBe(
		`(+${String(500 - listed.length)} more — lsp.diagnostics {"file":"src/many.ts"})`,
	)
	expect(block.length).toBeLessThanOrEqual(1_000)
})

test('6 · an edit that moves no diagnostic says "— unchanged" in one line', async () => {
	const body = Array.from(
		{ length: 500 },
		(_value, index) => `export const w${String(index)}: number = 'x'`,
	).join('\n')
	await writeFiles(root, { 'src/same.ts': `// one\n${body}\n` })
	const tools = engine.toolService({ inner: run() })

	const first = await callAsTool(tools, 'edit', {
		path: 'src/same.ts',
		oldText: '// one',
		newText: '// two',
	})
	expect(first.text).toContain('diagnostics: 500 in src/same.ts (500 errors)')

	const second = await callAsTool(tools, 'edit', {
		path: 'src/same.ts',
		oldText: '// two',
		newText: '// three',
	})
	expect(second.text).toBe(
		['edited src/same.ts (1 replacement)', '', 'diagnostics: 500 in src/same.ts — unchanged'].join('\n'),
	)
})

test('7 · a markdown edit appends nothing and starts no checker', async () => {
	const idle = createLsp({ workspace: root, env: FIXTURE_ENV, log: () => undefined, typescript: typeScriptDir() })
	try {
		const tools = idle.toolService({ inner: run() })
		const { text } = await callAsTool(tools, 'edit', {
			path: 'README.md',
			oldText: '# fixture',
			newText: '# fixture, edited',
		})
		expect(text).toBe('edited README.md (1 replacement)')
		expect(idle.status()).toBe('idle')
		expect(idle.workerPid()).toBeUndefined()
	} finally {
		await idle.dispose()
	}
})

test('8 · a failed call reaches the caller unchanged and checks nothing', async () => {
	await writeFiles(root, { 'src/broken.ts': 'export const x = 1\n' })
	const tools = engine.toolService({ inner: run() })

	const { text, isError } = await callAsTool(tools, 'edit', {
		path: 'src/broken.ts',
		oldText: 'this text does not occur',
		newText: 'whatever',
	})

	expect(isError).toBe(true)
	expect(text).toBe('edit: "oldText" was not found in src/broken.ts')
	expect(text).not.toContain('diagnostics')
})

test('9 · an edit that replaces text with itself appends nothing', async () => {
	await writeFiles(root, { 'src/broken.ts': 'export const x = 1\n' })
	const tools = engine.toolService({ inner: run() })

	const { text } = await callAsTool(tools, 'edit', {
		path: 'src/broken.ts',
		oldText: 'export const x = 1',
		newText: 'export const x = 1',
	})

	expect(text).toBe('no change: src/broken.ts (the replacement text is identical)')
})

test('10 · a write of a new file re-parses the project once and appends its block', async () => {
	await writeFiles(root, { 'src/anchor.ts': 'export const anchor = 1\n' })
	const tools = engine.toolService({ inner: run() })
	// A first check of the same project, so "one re-parse" is measured against a
	// project the child already holds.
	await engine.check({ file: join(root, 'src', 'anchor.ts') })
	const before = await engine.workerStatus()

	const { text } = await callAsTool(tools, 'write', {
		path: 'src/fresh.ts',
		content: "const fresh: number = 'x'\nexport {}\n",
	})

	expect(text.startsWith('wrote src/fresh.ts (')).toBe(true)
	expect(text).toContain('diagnostics: 1 in src/fresh.ts (1 error)')
	expect(text).toContain("✖ 1:7 TS2322 Type 'string' is not assignable to type 'number'.")

	const after = await engine.workerStatus()
	expect(before?.parses).toBeTypeOf('number')
	expect(after?.parses).toBe((before?.parses ?? 0) + 1)
})

test('11 · an apply_patch appends one block per changed file, in result order', async () => {
	await writeFiles(root, {
		'src/a.ts': 'export const value = 1\n',
		'src/b.ts': 'export const other = 2\n',
		'src/c.ts': "const third: number = 'z'\nexport {}\n",
	})
	const tools = engine.toolService({ inner: run() })

	const { text } = await callAsTool(tools, 'apply_patch', {
		files: [
			{ path: 'src/a.ts', content: "const first: number = 'x'\nexport {}\n" },
			{ path: 'src/b.ts', content: "const second: number = 'y'\nexport {}\n" },
		],
		// An error the patch did not introduce: a `(no change)` line must not be checked.
		noChange: ['src/c.ts'],
	})

	expect(text).toBe(
		[
			'patched 2 blocks in 2 files',
			'src/a.ts (changed)',
			'src/b.ts (changed)',
			'src/c.ts (no change)',
			'',
			'diagnostics: 1 in src/a.ts (1 error)',
			"✖ 1:7 TS2322 Type 'string' is not assignable to type 'number'.",
			'',
			'diagnostics: 1 in src/b.ts (1 error)',
			"✖ 1:7 TS2322 Type 'string' is not assignable to type 'number'.",
		].join('\n'),
	)
	expect(text).not.toContain('src/c.ts (1 error)')
})
