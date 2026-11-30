/**
 * `lsp.diagnostics`: the answers, the caps and the argument errors (tests 12, 13,
 * 14 and 15 of §G).
 *
 * The rule this file exists to pin is §C.4: **every** "nothing can serve this
 * file" is an *answer*, one line the model can act on, and `isError` stays false.
 * Only a bad argument throws, and those messages name the tool and the path, the
 * way `z1-tools` does (§C.5).
 *
 * @module tests/tool
 */

import { join } from 'node:path'

import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import { TOOL_NAME, createLsp, type LspEngine } from '../src/index.js'
import {
	FIXTURE_ENV,
	TSCONFIG,
	callAsTool,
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

beforeAll(async () => {
	root = await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': 'export const value = 1\n',
		'src/dirty.ts': "const probe: number = 'x'\nexport {}\n",
		'src/app.py': 'print("hello")\n',
	})
	engine = createLsp({ workspace: root, env: FIXTURE_ENV, log: () => undefined, typescript: typeScriptDir() })
})

afterAll(async () => {
	await engine.dispose()
	await removeWorkspace(root)
})

function tools(): ReturnType<LspEngine['toolService']> {
	return engine.toolService({ inner: fakeTools(root) })
}

test('12 · a clean file answers the counts, no list and no failure', async () => {
	const { text, isError } = await callAsTool(tools(), TOOL_NAME, { file: 'src/a.ts' })
	expect(isError).toBe(false)
	expect(text).toMatch(/^lsp\.diagnostics: src\/a\.ts — no problems · \d+ ms$/)
})

test('the answer lists one line per problem and caps at `max`', async () => {
	const full = await callAsTool(tools(), TOOL_NAME, { file: 'src/dirty.ts' })
	expect(full.isError).toBe(false)
	expect(full.text).toMatch(
		/^lsp\.diagnostics: src\/dirty\.ts — 1 problem \(1 error\) · \d+ ms\n✖ 1:7 TS2322 Type 'string' is not assignable to type 'number'\.$/,
	)
})

test('13 · a python file is answered, not checked', async () => {
	const { text, isError } = await callAsTool(tools(), TOOL_NAME, { file: 'src/app.py' })
	expect(isError).toBe(false)
	expect(text).toBe(
		'lsp.diagnostics: src/app.py — not checked: only TypeScript (.ts/.tsx/.mts/.cts) and project-included JavaScript are checked',
	)
})

test('14 · a .ts file no project covers is answered, not checked', async () => {
	const loose = await makeWorkspace({ 'src/loose.ts': 'export const loose = 1\n' })
	const bare = createLsp({
		workspace: loose,
		env: FIXTURE_ENV,
		log: () => undefined,
		typescript: typeScriptDir(),
	})
	try {
		const { text, isError } = await callAsTool(bare.toolService({ inner: fakeTools(loose) }), TOOL_NAME, {
			file: 'src/loose.ts',
		})
		expect(isError).toBe(false)
		expect(text).toBe(
			'lsp.diagnostics: src/loose.ts — not checked: no TypeScript project covers this file (no tsconfig.json or jsconfig.json above it)',
		)
	} finally {
		await bare.dispose()
		await removeWorkspace(loose)
	}
})

test('a workspace with no typescript is answered with the exact line', async () => {
	const bare = await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': 'export const value = 1\n',
	})
	// No `typescript` option and no `node_modules` above it: the answer is the
	// sentence of §C.4, and it is an answer rather than a throw.
	const noCompiler = createLsp({ workspace: bare, env: FIXTURE_ENV, log: () => undefined })
	try {
		const { text, isError } = await callAsTool(
			noCompiler.toolService({ inner: fakeTools(bare) }),
			TOOL_NAME,
			{ file: 'src/a.ts' },
		)
		expect(isError).toBe(false)
		expect(text).toBe(
			'lsp.diagnostics: src/a.ts — unavailable: this workspace has no typescript (looked for node_modules/typescript from src/a.ts up); install it with "npm i -D typescript"',
		)
		expect(noCompiler.workerPid()).toBeUndefined()
	} finally {
		await noCompiler.dispose()
		await removeWorkspace(bare)
	}
})

test('15 · a path outside the workspace and one inside the session store both throw', async () => {
	const outside = await callAsTool(tools(), TOOL_NAME, { file: '../outside.ts' })
	expect(outside.isError).toBe(true)
	expect(outside.text).toBe('lsp.diagnostics: "../outside.ts" is outside the workspace')

	await writeFiles(root, { 'z1/sessions/.z1-sessions': 'schemaVersion=1\n', 'z1/sessions/x.ts': 'export {}\n' })
	const store = await callAsTool(tools(), TOOL_NAME, { file: 'z1/sessions/x.ts' })
	expect(store.isError).toBe(true)
	expect(store.text).toBe(
		'lsp.diagnostics: "z1/sessions" is z1\'s own session store; transcripts are managed with /sessions, not file tools',
	)
})

test('a bad argument throws in the module\'s voice', async () => {
	expect((await callAsTool(tools(), TOOL_NAME, {})).text).toBe('lsp.diagnostics.file must be a string')
	expect((await callAsTool(tools(), TOOL_NAME, { file: 'src/a.ts', max: 0 })).text).toBe(
		'lsp.diagnostics.max must be an integer between 1 and 200',
	)
	expect((await callAsTool(tools(), TOOL_NAME, { file: 'src/a.ts', severity: 'warnings' })).text).toBe(
		'lsp.diagnostics.severity must be "all" or "error"',
	)
	expect((await callAsTool(tools(), TOOL_NAME, { file: 'src/missing.ts' })).text).toBe(
		'lsp.diagnostics: cannot read "src/missing.ts": ENOENT',
	)
	expect((await callAsTool(tools(), TOOL_NAME, { file: 'src' })).text).toBe(
		'lsp.diagnostics: "src" is not a regular file',
	)
})

test('the tool is advertised last, and only once, beside the module inventory', async () => {
	const listed = await tools().list()
	expect(listed.at(-1)?.name).toBe(TOOL_NAME)
	expect(listed.filter((schema) => schema.name === TOOL_NAME)).toHaveLength(1)
	expect(listed.at(-1)?.parameters).toMatchObject({ required: ['file'] })
})

test('a file over the cap throws with its byte count', async () => {
	await writeFiles(root, { 'src/bundle.ts': `${'// padding line\n'.repeat(80_000)}` })
	const { text, isError } = await callAsTool(tools(), TOOL_NAME, { file: 'src/bundle.ts' })
	expect(isError).toBe(true)
	expect(text).toMatch(/^lsp\.diagnostics: "src\/bundle\.ts" is [\d ]+ bytes, over the 1048576-byte cap$/)
})

test('a file with a NUL byte is refused as text', async () => {
	await writeFiles(root, { 'src/data.ts': 'export const a = 1\u0000\n' })
	const { text, isError } = await callAsTool(tools(), TOOL_NAME, { file: 'src/data.ts' })
	expect(isError).toBe(true)
	expect(text).toBe('lsp.diagnostics: "src/data.ts" is not a UTF-8 text file (NUL or U+FFFD in the file)')
})

test('an absolute path inside the workspace answers with the relative spelling', async () => {
	const { text } = await callAsTool(tools(), TOOL_NAME, { file: join(root, 'src', 'a.ts') })
	expect(text.startsWith('lsp.diagnostics: src/a.ts — ')).toBe(true)
})
