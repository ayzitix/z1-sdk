/**
 * The wiring: one checker across two runs, advertised once (test 20 of §G).
 *
 * This test runs the real `createRuntime`, so what it proves is the composition
 * rather than the engine: the decorator sits at the bottom of the per-run chain,
 * the tool is appended to the inventory the model sees, and the child belongs to
 * the **runtime**, not to a run.
 *
 * "One child" is asserted through the host's own registry
 * (`liveRunProcessPids`), the bookkeeping `trackHostChild` gives a process-exit
 * reaper — so a second spawn, or a run-end kill, shows up here as a number and
 * not as a guess. The last two assertions are the ones to read twice: after a
 * run's `dispose()` the child is **still alive**, and after `runtime.close()` it is
 * gone.
 *
 * @module tests/lsp-wiring
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import type { Json } from '@z1/node'
import { liveRunProcessPids } from '@z1/node-host'
import type { ToolService } from '@z1/runtime'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { createRuntime, loadRuntimeConfig, type Runtime } from '../src/index.ts'

const requireHere = createRequire(import.meta.url)

/** The repository's `typescript`, linked into the fixture as an install would be. */
function typeScriptDir(): string {
	return resolve(dirname(requireHere.resolve('typescript')), '..')
}

/** `z1-tools`' `edit`, reduced to the one call this test makes. */
function editTool(root: string): ToolService {
	return {
		list: async () => [],
		call: async (name: string, args: Json): Promise<Json> => {
			if (name !== 'edit') throw new Error(`tool "${name}" is not part of this fake`)
			const record = args as Record<string, Json>
			const path = String(record['path'] ?? '')
			const oldText = String(record['oldText'] ?? '')
			const newText = String(record['newText'] ?? '')
			const current = readFileSync(join(root, path), 'utf8')
			if (!current.includes(oldText)) throw new Error(`edit: "oldText" was not found in ${path}`)
			writeFileSync(join(root, path), current.replace(oldText, newText), 'utf8')
			return `edited ${path} (1 replacement)`
		},
	}
}

let root: string
let runtime: Runtime

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), 'z1-lsp-wiring-'))
	mkdirSync(join(root, 'src'), { recursive: true })
	mkdirSync(join(root, 'node_modules'), { recursive: true })
	writeFileSync(
		join(root, 'tsconfig.json'),
		`${JSON.stringify(
			{
				compilerOptions: {
					strict: true,
					noEmit: true,
					target: 'es2022',
					module: 'esnext',
					moduleResolution: 'bundler',
					skipLibCheck: true,
				},
				include: ['src'],
			},
			null,
			2,
		)}\n`,
		'utf8',
	)
	writeFileSync(join(root, 'src', 'a.ts'), 'export const value = 1\n', 'utf8')
	// A directory junction, so the workspace really holds a `typescript` the way an
	// installed project would: the host wiring passes no hint (§A.1).
	symlinkSync(typeScriptDir(), join(root, 'node_modules', 'typescript'), 'junction')
})

afterAll(async () => {
	await runtime?.close()
	rmSync(root, { recursive: true, force: true })
})

test('20 · two runs see one tool and one child, and only close() stops it', async () => {
	runtime = await createRuntime(
		loadRuntimeConfig({
			cwd: root,
			// A workspace's own `typescript` runs its top level, so the checker loads
			// it only for a directory whose person said yes: this fixture is that
			// person, and the record it writes stays inside the fixture. The deadline
			// is the one `packages/lsp/tests/helpers.ts` uses for the same reason —
			// this suite runs beside every other package's, and a first check that
			// loses a CPU race must not take the timeout path.
			env: {
				Z1_TRUST_CONFIG: '1',
				Z1_TRUST_FILE: join(root, 'trust.json'),
				Z1_LSP_TIMEOUT_MS: '30000',
			},
			overrides: {
				dbPath: join(root, 'runs.db'),
				graphsPath: join(root, 'graphs'),
				modulesPath: join(root, 'modules'),
				useMemory: false,
			},
		}),
	)
	const approval = { request: async () => 'allowed-once' as const }
	const before = new Set(liveRunProcessPids())

	/** One run's two assertions: the inventory, and the block on the edit. */
	async function runOnce(oldText: string, newText: string): Promise<void> {
		const handle = await runtime.beginRun({ approval, tools: editTool(root) })
		try {
			const listed = await handle.services.tools.list()
			// Exactly one declaration, from the decorator: the run's own inventory is
			// what the model is offered, and a duplicate name would be two tools.
			expect(listed.filter((schema) => schema.name === 'lsp.diagnostics')).toHaveLength(1)

			const result = await handle.services.tools.call('edit', {
				path: 'src/a.ts',
				oldText,
				newText,
			})
			expect(typeof result).toBe('string')
			const text = String(result)
			expect(text.startsWith('edited src/a.ts (1 replacement)\n\n')).toBe(true)
			expect(text).toContain('diagnostics: 1 in src/a.ts (1 error)')
			expect(text).toContain("✖ 1:7 TS2322 Type 'string' is not assignable to type 'number'.")
		} finally {
			await handle.dispose()
		}
	}

	await runOnce('export const value = 1', "const probe: number = 'x'\nexport {}")
	const afterFirst = liveRunProcessPids().filter((pid) => !before.has(pid))
	expect(afterFirst).toHaveLength(1)

	// The run ended; the child did not. That is the whole lifecycle decision (§D.3).
	await runOnce("const probe: number = 'x'", "const probe: number = 'y'")
	const afterSecond = liveRunProcessPids().filter((pid) => !before.has(pid))
	expect(afterSecond).toEqual(afterFirst)

	await runtime.close()
	expect(liveRunProcessPids().filter((pid) => !before.has(pid))).toEqual([])
	// Two cold starts of a real compiler and a runtime in between; the default
	// 5 s budget is for a unit test, and this one is not one.
}, 60_000)
