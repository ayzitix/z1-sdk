/**
 * The child's environment, and the recursion guard (§B.4, §B.8).
 *
 * A hook sees `baseProcessEnv` — PATH, HOME, LANG, temp dirs, `LC_*`, `*_PROXY` —
 * plus the Windows names a child cannot start without, plus the fixed `Z1_*`
 * names of the payload contract. Nothing else: not the provider keys, not
 * `Z1_DB`, not the rest of the host. The test sets real secrets in the *host*
 * environment first, so "not present" means "the allowlist dropped it" rather
 * than "there was nothing to drop".
 *
 * The second half is the guard that keeps a hook from forking the machine: a
 * child gets `Z1_HOOK_ACTIVE=1`, and a host process that already has it fires no
 * hooks at all — it says so in one line and returns the tool service it was
 * given, unchanged.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { createHooksService, loadHooksConfig } from '../src/index.ts'
import {
	argvHook,
	hooksDocument,
	loadFile,
	removeDirectory,
	serviceFor,
	temporaryDirectory,
	toolFixture,
	writeScript,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
	root = await temporaryDirectory('env')
})

afterAll(async () => {
	await removeDirectory(root)
})

describe("a hook's environment", () => {
	test('has PATH, HOME and the Z1_* names but no host secret, and an inherited Z1_HOOK_ACTIVE fires nothing', async () => {
		const workspace = join(root, 'env')
		mkdirSync(workspace, { recursive: true })
		const dump = join(workspace, 'env.json')
		const script = writeScript(
			workspace,
			'dump.mjs',
			[
				"import { writeFileSync } from 'node:fs'",
				`writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env), 'utf8')`,
				'',
			].join('\n'),
		)
		const file = join(workspace, 'hooks.json')
		writeFileSync(
			file,
			JSON.stringify(hooksDocument({ PreToolUse: [{ hooks: [argvHook(script)] }] })),
			'utf8',
		)

		// The host's own secrets: if the allowlist works, none of them is inherited.
		const secrets = {
			RIVER_API_KEY: 'river-secret',
			OPENAI_API_KEY: 'openai-secret',
			Z1_DB: 'C:\\should-not-appear.db',
		}
		const saved = new Map(Object.keys(secrets).map((key) => [key, process.env[key]]))
		Object.assign(process.env, secrets)
		try {
			const fixture = serviceFor(loadFile({ workspace, file }), { workspace })
			const tools = toolFixture({ write: () => 'wrote' })
			try {
				await fixture.service
					.toolService({ inner: tools.service, context: { runId: 'run_env', sessionId: 's1' } })
					.call('write', { path: 'a.ts' })
			} finally {
				await fixture.dispose()
			}
		} finally {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key]
				else process.env[key] = value
			}
		}

		const env = JSON.parse(readFileSync(dump, 'utf8')) as Record<string, string>
		expect(env['PATH']).toBeDefined()
		// HOME is only there when the host has one: `baseProcessEnv` copies what
		// exists and never invents a variable.
		if (process.env['HOME'] !== undefined) expect(env['HOME']).toBeDefined()

		expect(env['Z1_HOOK_EVENT']).toBe('PreToolUse')
		expect(env['Z1_HOOK_INDEX']).toBe('1')
		expect(env['Z1_HOOK_ACTIVE']).toBe('1')
		expect(env['Z1_RUN_ID']).toBe('run_env')
		expect(env['Z1_SESSION_ID']).toBe('s1')
		expect(env['Z1_WORKSPACE']).toBe(workspace)
		expect(env['Z1_TOOL_NAME']).toBe('write')

		expect(env['RIVER_API_KEY']).toBeUndefined()
		expect(env['OPENAI_API_KEY']).toBeUndefined()
		expect(env['Z1_DB']).toBeUndefined()

		// --- the recursion guard --------------------------------------------
		const inherited = loadHooksConfig({
			workspace,
			env: {
				XDG_CONFIG_HOME: join(workspace, 'xdg'),
				Z1_TRUST_FILE: join(workspace, 'trust.json'),
				Z1_HOOK_ACTIVE: '1',
			},
			file,
		})
		expect(inherited.disabled).toBe(
			'hooks · not running: Z1_HOOK_ACTIVE is set (a hook started this process)',
		)
		expect(inherited.warnings).toContain(inherited.disabled)

		const lines: string[] = []
		const service = createHooksService({
			config: inherited,
			workspace,
			env: {},
			log: (line) => lines.push(line),
		})
		expect(service.enabled).toBe(false)
		const inner = toolFixture({ write: () => 'wrote' })
		// The very same instance: a process that may not fire hooks must not wrap
		// the service either, so nothing about the run changes.
		expect(service.toolService({ inner: inner.service })).toBe(inner.service)
		const result = await service.fire('SessionStart', { source: 'startup', tools: [] })
		expect(result.runs).toEqual([])
		expect(inner.calls).toHaveLength(0)
		await service.dispose()
	})
})
