/**
 * The trust gate on a workspace `hooks.json`.
 *
 * The workspace file can start commands, so it runs only when the person said
 * so — `Z1_TRUST_CONFIG=1` or a recorded sha256 that still matches. Untrusted it
 * is *skipped* with one line, and changed since it was trusted it is skipped
 * with a different line. Both are the point: refusing would make every cloned
 * repository unrunnable, and carrying trust across a `git pull` that rewrote the
 * file is the attack the digest exists to stop.
 *
 * The digest is semantic — sorted keys of the parsed document — so reformatting
 * the same file keeps trust while one changed command loses it, which the second
 * test asserts in that order.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { loadHooksConfig, recordHookTrust } from '../src/index.ts'
import {
	argvHook,
	hooksDocument,
	removeDirectory,
	serviceFor,
	temporaryDirectory,
	writeScript,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
	root = await temporaryDirectory('trust')
})

afterAll(async () => {
	await removeDirectory(root)
})

function appendScript(file: string, marker: string): string {
	return [
		"import { appendFileSync } from 'node:fs'",
		`appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(marker)} + '\\n')`,
		'',
	].join('\n')
}

interface Workspace {
	readonly directory: string
	readonly xdg: string
	readonly trustPath: string
	readonly log: string
	readonly userScript: string
	readonly workspaceScript: string
}

/** A directory with a user file, a workspace file and one log both write to. */
function makeWorkspace(label: string): Workspace {
	const directory = join(root, label)
	const xdg = join(directory, 'xdg')
	mkdirSync(join(xdg, 'z1'), { recursive: true })
	const log = join(directory, 'ran.log')
	const userScript = writeScript(directory, 'user.mjs', appendScript(log, 'user'))
	const workspaceScript = writeScript(directory, 'workspace.mjs', appendScript(log, 'workspace'))
	writeFileSync(
		join(xdg, 'z1', 'hooks.json'),
		JSON.stringify(hooksDocument({ SessionStart: [{ hooks: [argvHook(userScript)] }] })),
		'utf8',
	)
	writeFileSync(
		join(directory, 'hooks.json'),
		JSON.stringify(hooksDocument({ SessionStart: [{ hooks: [argvHook(workspaceScript)] }] })),
		'utf8',
	)
	return { directory, xdg, trustPath: join(directory, 'trust.json'), log, userScript, workspaceScript }
}

function load(space: Workspace) {
	return loadHooksConfig({
		workspace: space.directory,
		env: { XDG_CONFIG_HOME: space.xdg, Z1_TRUST_FILE: space.trustPath },
	})
}

describe('an untrusted workspace file', () => {
	test('is skipped with the ignored line, its hooks never run, and the user file still does', async () => {
		const space = makeWorkspace('untrusted')
		const config = load(space)

		expect(config.warnings).toEqual([
			'hooks: ./hooks.json ignored: hooks run commands; run `z1 hooks trust` to allow it',
		])
		expect(config.files.map((file) => file.read)).toEqual([true, false])
		expect(config.files[1]?.trust).toBe('untrusted')
		// One hook, not two: the workspace file contributed nothing.
		expect(config.count).toBe(1)
		expect(config.hooks.get('SessionStart')?.map((spec) => spec.source.kind)).toEqual(['user'])

		const fixture = serviceFor(config, { workspace: space.directory })
		try {
			await fixture.service.fire('SessionStart', { source: 'startup', tools: [] })
		} finally {
			await fixture.dispose()
		}
		expect(readFileSync(space.log, 'utf8').trim().split('\n')).toEqual(['user'])
	})
})

describe('after z1 hooks trust', () => {
	test('a reformat keeps trust and one changed command loses it, with no workspace hook run', async () => {
		const space = makeWorkspace('changed')
		const file = join(space.directory, 'hooks.json')
		const document = JSON.parse(readFileSync(file, 'utf8')) as unknown
		recordHookTrust({ workspace: space.directory, document, trustPath: space.trustPath })

		const trusted = load(space)
		expect(trusted.warnings).toEqual([])
		expect(trusted.files[1]?.trust).toBe('trusted')
		expect(trusted.count).toBe(2)

		// Reformatting is not a change: the digest is of the parsed document with
		// sorted keys, so two-space and four-space JSON are the same file.
		writeFileSync(file, `${JSON.stringify(document, null, 4)}\n`, 'utf8')
		expect(load(space).files[1]?.trust).toBe('trusted')

		// One different command is: the file the person trusted is not this file.
		const changed = hooksDocument({
			SessionStart: [{ hooks: [argvHook(space.workspaceScript, { timeoutMs: 5_000 })] }],
		})
		writeFileSync(file, JSON.stringify(changed), 'utf8')
		const stale = load(space)
		expect(stale.warnings).toEqual([
			'hooks: ./hooks.json changed since it was trusted; run `z1 hooks trust` to allow it',
		])
		expect(stale.files[1]?.trust).toBe('changed')
		expect(stale.count).toBe(1)

		const fixture = serviceFor(stale, { workspace: space.directory })
		try {
			await fixture.service.fire('SessionStart', { source: 'startup', tools: [] })
		} finally {
			await fixture.dispose()
		}
		expect(readFileSync(space.log, 'utf8').trim().split('\n')).toEqual(['user'])
	})
})
