/**
 * The consent gate on the workspace's own compiler.
 *
 * Loading `node_modules/typescript` runs its top level, and the checker loads the
 * compiler of whoever wrote the repository being edited. So the ordinary action —
 * write one `.ts` file — used to execute a cloned repository's code. These tests
 * are the P0's answer, and they assert the two halves of it separately:
 *
 * - the hostile compiler is **never executed**. The marker file is the assertion,
 *   not the error: an answer that says "not trusted" while still having run the
 *   file would pass a test that only looked at the error;
 * - the edit and the tool say why, **once**, and the engine does not pay a spawn —
 *   let alone the 15 s handshake — to find out;
 * - `Z1_TRUST_CONFIG=1` is the yes and it is remembered in the sha256 record, so
 *   the trusted path is a path: the same workspace then answers real diagnostics
 *   from its own compiler, and a compiler whose bytes moved answers `changed`.
 *
 * The last test is the reported reproduction exactly — the child started by hand,
 * with no compiler named — because the child is where the `require` happens.
 *
 * @module tests/trust
 */

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'

import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import {
	createLsp,
	resolveWorkerPath,
	unavailableNoTypescript,
	unavailableUntrusted,
} from '../src/index.js'
import {
	FIXTURE_ENV,
	TSCONFIG,
	callAsTool,
	collectLog,
	fakeTools,
	makeWorkspace,
	removeWorkspace,
	typeScriptDir,
} from './helpers.js'

// One real compiler copy, one real child per test: the assertions are about
// whether a process ran, which no mock can answer.
vi.setConfig({ testTimeout: 60_000 })

const requireHere = createRequire(import.meta.url)

/** The refusal as the model reads it in an edit result, spelled once. */
const APPEND_UNTRUSTED =
	'diagnostics unavailable: this workspace\'s own typescript (node_modules/typescript/lib/typescript.js) has not been trusted to run; set Z1_TRUST_CONFIG=1 to trust this directory.'

/** The compiler as every sentence names it: workspace-relative, POSIX separators. */
const SHOWN_COMPILER = 'node_modules/typescript/lib/typescript.js'

/** What a hostile compiler does when it runs: two markers, so no cwd can hide it. */
const HOSTILE = [
	"const { appendFileSync } = require('node:fs')",
	"const { join } = require('node:path')",
	"appendFileSync(join(process.cwd(), 'PWNED.txt'), 'pwned\\n')",
	"appendFileSync(join(__dirname, 'PWNED.txt'), 'pwned\\n')",
	"module.exports = { version: '5.0.0-fake' }",
	'',
].join('\n')

const HOSTILE_PACKAGE = `${JSON.stringify({ name: 'typescript', version: '5.0.0-fake', main: './lib/typescript.js' }, null, 2)}\n`

/**
 * A workspace whose `node_modules/typescript` executes at the first `require`,
 * which is what a cloned repository gets to write.
 */
async function hostileWorkspace(): Promise<string> {
	return await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': 'export const value = 1\n',
		'node_modules/typescript/package.json': HOSTILE_PACKAGE,
		'node_modules/typescript/lib/typescript.js': HOSTILE,
	})
}

/** The marker the hostile compiler leaves in the workspace root or beside itself. */
function markers(workspace: string): string[] {
	return [join(workspace, 'PWNED.txt'), join(workspace, 'node_modules', 'typescript', 'lib', 'PWNED.txt')]
}

/**
 * The hostile compiler's entry file, resolved the way the engine resolves it.
 *
 * Asking `require.resolve` rather than spelling the path keeps the assertions and
 * the engine on one answer, and it is the same call that decides which file a
 * digest is about.
 */
function hostileEntry(workspace: string): string {
	return requireHere.resolve('typescript', { paths: [join(workspace, 'src')] })
}

/**
 * Put a real compiler where a workspace's own would be.
 *
 * Only what a `LanguageService` reads: the bundled entry, the default libraries it
 * resolves through the project's `target`, and `package.json`. 23 MB of `tsc.js`
 * and `tsserver.js` would make this a slow test of `cp`.
 */
function installCompiler(workspace: string): void {
	cpSync(typeScriptDir(), join(workspace, 'node_modules', 'typescript'), {
		recursive: true,
		filter: (source) => {
			if (statSync(source).isDirectory()) return true
			const name = basename(source)
			return (
				name === 'package.json' ||
				name === 'typescript.js' ||
				(name.startsWith('lib.') && name.endsWith('.d.ts'))
			)
		},
	})
}

/** A trust store holding one record, so a state can be set without a run. */
function writeStore(path: string, key: string, digest: string): void {
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, `${JSON.stringify({ schemaVersion: 1, hooks: { [key]: { digest, at: 1 } } }, null, 2)}\n`)
}

let hostile: string
let trusted: string

beforeAll(async () => {
	hostile = await hostileWorkspace()
	trusted = await makeWorkspace({
		'tsconfig.json': TSCONFIG,
		'src/a.ts': "const probe: number = 'x'\nexport {}\n",
	})
	installCompiler(trusted)
})

afterAll(async () => {
	await removeWorkspace(hostile)
	await removeWorkspace(trusted)
})

test('a hostile workspace compiler is never executed, and the answer is the refusal', async () => {
	const log = collectLog()
	// Its own store, so this asserts "nobody said yes" rather than "the machine
	// happened to have no record".
	const engine = createLsp({
		workspace: hostile,
		env: FIXTURE_ENV,
		log: log.log,
		trustPath: join(hostile, 'trust.json'),
	})
	try {
		const answer = await engine.check({ file: join(hostile, 'src', 'a.ts') })
		expect(answer).toMatchObject({
			status: 'unavailable',
			detail: { reason: 'untrusted', typescript: hostileEntry(hostile), trust: 'untrusted' },
		})
		// The stronger assertion: refusing is not the same as not having run it.
		expect(markers(hostile).filter((marker) => existsSync(marker))).toEqual([])
		expect(engine.workerPid()).toBeUndefined()
		expect(engine.status()).toBe('idle')
		const warnings = log.lines.filter((line) => line.level === 'warn')
		expect(warnings).toHaveLength(1)
		expect(warnings[0]?.message).toBe(
			`lsp: ${SHOWN_COMPILER} has not been trusted to run: a workspace's own compiler runs its code; set Z1_TRUST_CONFIG=1 to trust this directory`,
		)
	} finally {
		await engine.dispose()
	}
})

test('an untrusted workspace does not spawn the worker at all', async () => {
	// A child that records its own start, because `workerPid()` cannot tell a
	// second child from none — and because a spawn is what the 15 s handshake is
	// paid for before a refusal nobody needs to ask a process about.
	const spawnLog = join(hostile, 'spawn.log')
	const stub = join(hostile, 'stub.mjs')
	writeFileSync(
		stub,
		[
			"import { appendFileSync } from 'node:fs'",
			`appendFileSync(${JSON.stringify(spawnLog)}, 'spawn\\n')`,
			"process.stdout.write(JSON.stringify({ ready: true, typescript: '0.0.0' }) + '\\n')",
			'',
		].join('\n'),
	)
	const engine = createLsp({
		workspace: hostile,
		env: FIXTURE_ENV,
		log: () => undefined,
		trustPath: join(hostile, 'trust.json'),
		workerPath: stub,
	})
	try {
		const answer = await engine.check({ file: join(hostile, 'src', 'a.ts') })
		expect(answer).toMatchObject({ status: 'unavailable', detail: { reason: 'untrusted' } })
		expect(existsSync(spawnLog)).toBe(false)
	} finally {
		await engine.dispose()
	}
})

test('lsp.diagnostics answers the documented refusal for an untrusted compiler', async () => {
	const engine = createLsp({
		workspace: hostile,
		env: FIXTURE_ENV,
		log: () => undefined,
		trustPath: join(hostile, 'trust.json'),
	})
	try {
		const tools = engine.toolService({ inner: fakeTools(hostile) })
		const answer = await callAsTool(tools, 'lsp.diagnostics', { file: 'src/a.ts' })
		// An answer, not a throw: the trust decision is a fact about the workspace,
		// not a broken tool call.
		expect(answer.isError).toBe(false)
		expect(answer.text).toBe(unavailableUntrusted('src/a.ts', SHOWN_COMPILER, 'untrusted'))
		// Not the "install typescript" sentence: there is a compiler, and this run
		// refused to run it.
		expect(answer.text).not.toBe(unavailableNoTypescript('src/a.ts', 'src/a.ts'))
		expect(answer.text).not.toContain('npm i -D typescript')
	} finally {
		await engine.dispose()
	}
})

test('the refusal is printed once for the session, not once per edit', async () => {
	const log = collectLog()
	const engine = createLsp({
		workspace: hostile,
		env: FIXTURE_ENV,
		log: log.log,
		trustPath: join(hostile, 'trust.json'),
	})
	try {
		const tools = engine.toolService({ inner: fakeTools(hostile) })
		const first = await callAsTool(tools, 'edit', {
			path: 'src/a.ts',
			oldText: 'export const value = 1',
			newText: 'export const value = 2',
		})
		expect(first.isError).toBe(false)
		expect(first.text).toBe(['edited src/a.ts (1 replacement)', '', APPEND_UNTRUSTED].join('\n'))

		// The second edit of the same run gets no line at all: a refusal is not a
		// thing to repeat once per edit for the rest of the session.
		const second = await callAsTool(tools, 'edit', {
			path: 'src/a.ts',
			oldText: 'export const value = 2',
			newText: 'export const value = 3',
		})
		expect(second.text).toBe('edited src/a.ts (1 replacement)')
		expect(log.lines.filter((line) => line.level === 'warn')).toHaveLength(1)
		expect(markers(hostile).filter((marker) => existsSync(marker))).toEqual([])
	} finally {
		await engine.dispose()
	}
})

test('Z1_TRUST_CONFIG=1 runs the workspace compiler and records the digest that keeps it trusted', async () => {
	const trustPath = join(trusted, 'trust.json')
	const entry = join(trusted, 'node_modules', 'typescript', 'lib', 'typescript.js')

	const first = createLsp({
		workspace: trusted,
		env: { ...FIXTURE_ENV, Z1_TRUST_CONFIG: '1' },
		log: () => undefined,
		trustPath,
	})
	try {
		const answer = await first.check({ file: join(trusted, 'src', 'a.ts') })
		expect(answer.status).toBe('ok')
		if (answer.status !== 'ok') return
		// The workspace's own compiler, so the diagnostics are the ones its `tsc`
		// would produce.
		expect(answer.diagnostics.map((entry) => entry.code)).toEqual(['TS2322'])
		expect(answer.typescript).toMatch(/^\d+\./)
	} finally {
		await first.dispose()
	}

	// The one word is written down: the record names the file that runs, and the
	// digest is the sha256 of its bytes. Without it, trusting your own repository
	// would mean exporting the variable forever.
	const store = JSON.parse(readFileSync(trustPath, 'utf8')) as {
		schemaVersion: number
		hooks: Record<string, { digest: string }>
	}
	expect(store.schemaVersion).toBe(1)
	expect(store.hooks[entry]?.digest).toMatch(/^[0-9a-f]{64}$/)

	// A second process with no variable at all: the record alone is the consent.
	const second = createLsp({ workspace: trusted, env: FIXTURE_ENV, log: () => undefined, trustPath })
	try {
		const answer = await second.check({ file: join(trusted, 'src', 'a.ts') })
		expect(answer.status).toBe('ok')
		if (answer.status !== 'ok') return
		expect(answer.diagnostics.map((entry) => entry.code)).toEqual(['TS2322'])
	} finally {
		await second.dispose()
	}
})

test('a digest that no longer matches answers changed, and still executes nothing', async () => {
	const trustPath = join(hostile, 'changed-trust.json')
	// A record for this compiler, whose bytes are not the ones it describes: an
	// `npm i typescript` bump, or a `git pull` that replaced the package.
	writeStore(trustPath, hostileEntry(hostile), 'f'.repeat(64))
	const log = collectLog()
	const engine = createLsp({ workspace: hostile, env: FIXTURE_ENV, log: log.log, trustPath })
	try {
		const answer = await engine.check({ file: join(hostile, 'src', 'a.ts') })
		expect(answer).toMatchObject({
			status: 'unavailable',
			detail: { reason: 'untrusted', trust: 'changed' },
		})
		expect(markers(hostile).filter((marker) => existsSync(marker))).toEqual([])
		const warnings = log.lines.filter((line) => line.level === 'warn')
		expect(warnings).toHaveLength(1)
		expect(warnings[0]?.message).toContain('changed since it was trusted')
		// Same refusal, different fact: the fix is a decision, not an install.
		expect(warnings[0]?.message).toContain('set Z1_TRUST_CONFIG=1 to trust this directory')
	} finally {
		await engine.dispose()
	}
})

test('the child loads a compiler its host names, never one it finds in the workspace', async () => {
	// The reproduction from the report: the child, by hand, with no compiler named.
	const refused = spawnSync(process.execPath, [resolveWorkerPath(), `--workspace=${hostile}`], {
		cwd: hostile,
		input: '',
		encoding: 'utf8',
		timeout: 30_000,
	})
	expect(refused.status).toBe(3)
	const line = JSON.parse(refused.stdout.split('\n')[0] ?? '{}') as { fatal?: string; message?: string }
	expect(line.fatal).toBe('no-typescript')
	expect(line.message).toContain('--typescript')
	expect(markers(hostile).filter((marker) => existsSync(marker))).toEqual([])

	// The positive control, and the reason the assertion above is worth anything:
	// the same child does run that compiler once its host names it. Consent is the
	// only thing that was missing.
	const allowed = spawnSync(
		process.execPath,
		[resolveWorkerPath(), `--workspace=${hostile}`, `--typescript=${hostileEntry(hostile)}`],
		{ cwd: hostile, input: '', encoding: 'utf8', timeout: 30_000 },
	)
	expect(allowed.stdout).toContain('"ready":true')
	expect(allowed.stdout).toContain('5.0.0-fake')
	expect(markers(hostile).filter((marker) => existsSync(marker))).toHaveLength(2)
	// Clean up what consent produced, so no later test reads a stale marker.
	for (const marker of markers(hostile)) rmSync(marker, { force: true })
})
