/**
 * The deadline, and what a hung hook costs (§B.6, §C.2, §C.3).
 *
 * Two things are asserted, and they are separate on purpose. The run **ends**:
 * the group is SIGTERMed, SIGKILLed after the one-second grace, and no pid from
 * the run answers afterwards — a hook cannot outlive its deadline. And the run
 * **continues**: with the default `onError: "allow"` the tool still runs once the
 * deadline has elapsed, and with `onError: "deny"` the call is blocked with the
 * failure as its reason, `timed out after 250 ms`.
 *
 * The grace itself is only observable where a graceful signal exists: on Windows
 * `child.kill('SIGTERM')` is `TerminateProcess`, so the leader dies at the
 * deadline and the SIGKILL stage has nothing left to signal. The same code path
 * runs there; the test says which half is a platform fact and which is ours.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { liveRunProcessPids } from '@z1/node-host'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { HOOK_KILL_GRACE_MS } from '../src/index.ts'
import {
	argvHook,
	HAS_PROCESS_GROUPS,
	hooksDocument,
	loadFile,
	removeDirectory,
	serviceFor,
	temporaryDirectory,
	toolFixture,
	waitForDead,
	writeScript,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
	root = await temporaryDirectory('timeout')
})

afterAll(async () => {
	await removeDirectory(root)
})

/**
 * A hook that hangs and reports what happened to it.
 *
 * It writes its own pid, traps SIGTERM and records that the graceful signal
 * landed, then keeps the event loop busy so only a real kill can end it.
 */
function hangScript(directory: string, pidFile: string, termFile: string): string {
	return writeScript(
		directory,
		'hang.mjs',
		[
			"import { writeFileSync } from 'node:fs'",
			`writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8')`,
			`process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(termFile)}, 'sigterm', 'utf8') })`,
			'setInterval(() => {}, 1_000)',
			'',
		].join('\n'),
	)
}

interface Hang {
	readonly workspace: string
	readonly pidFile: string
	readonly termFile: string
	readonly fixture: ReturnType<typeof serviceFor>
}

function hangWorkspace(label: string, extra: Record<string, unknown>): Hang {
	const workspace = join(root, label)
	mkdirSync(workspace, { recursive: true })
	const pidFile = join(workspace, 'hook.pid')
	const termFile = join(workspace, 'hook.sigterm')
	const script = hangScript(workspace, pidFile, termFile)
	const file = join(workspace, 'hooks.json')
	const hook = argvHook(script, extra)
	const document = hooksDocument({ PreToolUse: [{ matcher: 'write', hooks: [hook] }] })
	writeFileSync(file, JSON.stringify(document), 'utf8')
	const config = loadFile({ workspace, file })
	return { workspace, pidFile, termFile, fixture: serviceFor(config, { workspace }) }
}

describe('a hook that hangs past its deadline', () => {
	test('is SIGTERMed and then SIGKILLed after the grace, no pid survives, and the tool still runs', async () => {
		const hang = hangWorkspace('allow', { timeoutMs: 300 })
		const tools = toolFixture({ write: () => 'wrote' })
		const started = Date.now()
		try {
			const result = await hang.fixture.service
				.toolService({ inner: tools.service })
				.call('write', { path: 'a.ts' })
			const elapsed = Date.now() - started

			// The run continued: with `onError: "allow"` the default, a broken guard
			// costs the hook, not the call.
			expect(result).toBe('wrote')
			expect(tools.calls).toHaveLength(1)
			expect(elapsed).toBeGreaterThanOrEqual(300 - 20)

			const entry = hang.fixture.runs[0]
			expect(entry?.outcome).toBe('timed_out')
			expect(entry?.reason).toBe('timed out after 300 ms')

			// Nothing survives the run.
			const pid = Number(readFileSync(hang.pidFile, 'utf8'))
			expect(await waitForDead(pid)).toBe(true)
			expect(liveRunProcessPids()).not.toContain(pid)

			if (HAS_PROCESS_GROUPS) {
				// SIGTERM landed, the child trapped it, and the grace gave it a second
				// before SIGKILL — so the deadline is not the only thing that was tried.
				expect(existsSync(hang.termFile)).toBe(true)
				expect(elapsed).toBeGreaterThanOrEqual(300 + HOOK_KILL_GRACE_MS - 100)
			}
		} finally {
			await hang.fixture.dispose()
		}
	})

	test('with onError deny, blocks the call with the deadline as its reason and reports timed_out', async () => {
		const hang = hangWorkspace('deny', { timeoutMs: 250, onError: 'deny' })
		const tools = toolFixture({ write: () => 'wrote' })
		try {
			const service = hang.fixture.service.toolService({ inner: tools.service })
			await expect(service.call('write', { path: 'a.ts' })).rejects.toThrow(
				'tool "write" was blocked by a PreToolUse hook (PreToolUse[1]): timed out after 250 ms',
			)
			expect(tools.calls).toHaveLength(0)
			// The outcome `z1 hooks test` prints for the same hook.
			expect(hang.fixture.runs[0]?.outcome).toBe('timed_out')

			const pid = Number(readFileSync(hang.pidFile, 'utf8'))
			expect(await waitForDead(pid)).toBe(true)
		} finally {
			await hang.fixture.dispose()
		}
	})
})
