/**
 * `hooks.json`: which files load, in what order, and what each refusal says.
 *
 * Two behaviours are worth a spec of their own. Per event the user file's hooks
 * run before the workspace file's, because the numbering (`PreToolUse[1]`) is
 * shared and a person's own guard must be the one that runs first — the test
 * asserts the order by running two scripts that append to one log. And every
 * refusal is a single line naming the file and the position, with no hooks
 * contributed: with a config file that runs commands, a message a person cannot
 * grep for is a message they cannot fix.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { loadHooksConfig } from '../src/index.ts'
import {
	argvHook,
	hooksDocument,
	loadFile,
	removeDirectory,
	serviceFor,
	temporaryDirectory,
	writeScript,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
	root = await temporaryDirectory('config')
})

afterAll(async () => {
	await removeDirectory(root)
})

/** A hook program that appends one line to `file`. */
function appendScript(file: string, marker: string): string {
	return [
		"import { appendFileSync } from 'node:fs'",
		`appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(marker)} + '\\n')`,
		'',
	].join('\n')
}

describe('precedence', () => {
	test('a user file and a trusted workspace file both load, and the user file runs first', async () => {
		const workspace = join(root, 'order')
		const xdg = join(workspace, 'xdg')
		mkdirSync(join(xdg, 'z1'), { recursive: true })
		const log = join(workspace, 'order.log')
		const userScript = writeScript(workspace, 'user.mjs', appendScript(log, 'user'))
		const workspaceScript = writeScript(workspace, 'workspace.mjs', appendScript(log, 'workspace'))

		writeFileSync(
			join(xdg, 'z1', 'hooks.json'),
			JSON.stringify(hooksDocument({ SessionStart: [{ hooks: [argvHook(userScript)] }] })),
			'utf8',
		)
		writeFileSync(
			join(workspace, 'hooks.json'),
			JSON.stringify(hooksDocument({ SessionStart: [{ hooks: [argvHook(workspaceScript)] }] })),
			'utf8',
		)

		const config = loadHooksConfig({
			workspace,
			env: {
				XDG_CONFIG_HOME: xdg,
				Z1_TRUST_FILE: join(workspace, 'trust.json'),
				Z1_TRUST_CONFIG: '1',
			},
		})

		expect(config.files.map((file) => file.kind)).toEqual(['user', 'workspace'])
		expect(config.files.map((file) => file.trust)).toEqual(['trusted', 'explicit'])
		const sessionStart = config.hooks.get('SessionStart') ?? []
		expect(sessionStart.map((spec) => spec.index)).toEqual([1, 2])
		expect(sessionStart.map((spec) => spec.source.kind)).toEqual(['user', 'workspace'])
		expect(config.count).toBe(2)

		const fixture = serviceFor(config, { workspace })
		try {
			const result = await fixture.service.fire('SessionStart', { source: 'startup', tools: [] })
			expect(result.blocked).toBe(false)
		} finally {
			await fixture.dispose()
		}
		expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['user', 'workspace'])
	})
})

describe('validation', () => {
	test('an unknown key, a bad schemaVersion, an invalid matcher and a Stop matcher each give one line and no hooks', () => {
		const workspace = join(root, 'invalid')
		mkdirSync(workspace, { recursive: true })
		const script = writeScript(workspace, 'noop.mjs', 'process.exit(0)\n')
		const hook = argvHook(script)

		const cases: { readonly document: unknown; readonly expected: (path: string) => string }[] = [
			{
				document: { schemaVersion: 1, timeout: 10, hooks: {} },
				expected: (path) =>
					`hooks: "${path}" has unknown key "timeout"; expected schemaVersion, enabled, defaults, hooks`,
			},
			{
				document: { schemaVersion: 2, hooks: {} },
				expected: (path) => `hooks: "${path}": schemaVersion must be 1`,
			},
			{
				document: hooksDocument({ PreToolUse: [{ matcher: '(', hooks: [hook] }] }),
				expected: (path) =>
					`hooks: "${path}": PreToolUse[1].matcher is not a valid regular expression: Unterminated group`,
			},
			{
				document: hooksDocument({ Stop: [{ matcher: 'write', hooks: [hook] }] }),
				expected: (path) =>
					`hooks: "${path}": Stop[1].matcher is only valid for PreToolUse and PostToolUse`,
			},
			{
				document: hooksDocument({ PreToolUse: [{ hooks: [{ command: '' }] }] }),
				expected: (path) =>
					`hooks: "${path}": PreToolUse[1].hooks[0].command must be a non-empty string`,
			},
			{
				document: hooksDocument({ PreToolUse: [{ hooks: [argvHook(script, { timeoutMs: 0 })] }] }),
				expected: (path) =>
					`hooks: "${path}": PreToolUse[1].hooks[0].timeoutMs must be an integer between 1 and 300000`,
			},
			{
				document: hooksDocument({ PreToolUse: [{ hooks: [argvHook(script, { async: true })] }] }),
				expected: (path) =>
					`hooks: "${path}": PreToolUse[1].hooks[0].async is not allowed: a verdict must be known before the call`,
			},
			{
				document: hooksDocument({ PreToolUse: { hooks: [hook] } }),
				expected: (path) => `hooks: "${path}": PreToolUse must be an array of matcher groups`,
			},
			{
				document: hooksDocument({ PreTool: [{ hooks: [hook] }] }),
				expected: (path) =>
					`hooks: "${path}": unknown event "PreTool"; expected SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop`,
			},
		]

		for (const [index, entry] of cases.entries()) {
			const file = join(workspace, `case-${String(index)}.json`)
			writeFileSync(file, JSON.stringify(entry.document), 'utf8')
			const config = loadFile({ workspace, file })
			expect(config.warnings).toEqual([entry.expected(file)])
			expect(config.count).toBe(0)
			expect(config.hooks.get('PreToolUse')).toEqual([])
			expect(config.hooks.get('Stop')).toEqual([])
		}
	})
})
