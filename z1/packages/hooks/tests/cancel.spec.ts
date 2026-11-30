/**
 * Ctrl-C reaches the child (§C.4).
 *
 * A hook is a child with a deadline of its own — 10 s by default, 300 s at most
 * — and a run that is aborted must not wait it out: the person pressed Ctrl-C,
 * and an interrupt that takes the hook's full deadline is not an interrupt. So
 * the run's signal goes to `runProcess`, which signals the group, SIGKILLs what
 * is left after the grace, and settles `cancelled`.
 *
 * Three facts are asserted, and they are separate on purpose: the call ends long
 * before the deadline (a hook that waited it out would take 60 s here), the
 * outcome is `cancelled` rather than `timed_out` or `failure`, and the child is
 * gone rather than merely abandoned. The last test holds the other half: with no
 * run signal the service's own `dispose()` still ends a hook, which is the path
 * every session-scoped event uses.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { liveRunProcessPids } from '@z1/node-host'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import {
	argvHook,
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
	root = await temporaryDirectory('cancel')
})

afterAll(async () => {
	await removeDirectory(root)
})

/** A deadline no test can wait out: only a real cancel ends this hook in time. */
const DEADLINE_MS = 60_000

/**
 * Poll for a file a child writes as its first act.
 *
 * A hook is spawned asynchronously, so a spec that aborts "immediately" would
 * prove nothing about a running child: it would only exercise a signal that
 * arrived before the spawn. Waiting for the pid file is what makes the abort
 * land mid-call.
 */
async function readWhenWritten(path: string, timeoutMs = 15_000): Promise<string> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		try {
			const text = readFileSync(path, 'utf8').trim()
			if (text !== '') return text
		} catch {
			// Not yet: the child has not reached its first statement.
		}
		await new Promise<void>((resolve) => setTimeout(resolve, 25))
	}
	throw new Error(`${path} was never written`)
}

interface Hang {
	readonly pidFile: string
	readonly fixture: ReturnType<typeof serviceFor>
}

/** A workspace whose one `PreToolUse` hook writes its pid and then never ends. */
function hangWorkspace(label: string): Hang {
	const workspace = join(root, label)
	mkdirSync(workspace, { recursive: true })
	const pidFile = join(workspace, 'hook.pid')
	const script = writeScript(
		workspace,
		'hang.mjs',
		[
			"import { writeFileSync } from 'node:fs'",
			`writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8')`,
			'setInterval(() => {}, 1_000)',
			'',
		].join('\n'),
	)
	const file = join(workspace, 'hooks.json')
	writeFileSync(
		file,
		JSON.stringify(
			hooksDocument({
				PreToolUse: [{ matcher: 'write', hooks: [argvHook(script, { timeoutMs: DEADLINE_MS })] }],
			}),
		),
		'utf8',
	)
	return { pidFile, fixture: serviceFor(loadFile({ workspace, file }), { workspace }) }
}

describe('an aborted run', () => {
	test('kills the hook child mid-call and answers cancelled instead of waiting out the deadline', async () => {
		const hang = hangWorkspace('run-signal')
		const tools = toolFixture({ write: () => 'wrote' })
		const controller = new AbortController()
		const service = hang.fixture.service.toolService({
			inner: tools.service,
			signal: controller.signal,
		})
		try {
			const started = Date.now()
			const call = service.call('write', { path: 'a.ts' })
			const pid = Number(await readWhenWritten(hang.pidFile))
			controller.abort()
			const result = await call
			const elapsed = Date.now() - started

			// `cancelled` is never a block, so the tool still runs and the model
			// still gets its answer — only the wait was cut short.
			expect(result).toBe('wrote')
			expect(tools.calls).toHaveLength(1)
			// Well under the 60 s deadline: a hook that ignored the abort would
			// spend it, and this assertion is what says so.
			expect(elapsed).toBeLessThan(10_000)

			const entry = hang.fixture.runs[0]
			expect(entry?.outcome).toBe('cancelled')
			expect(entry?.signal).toBe(null)

			expect(await waitForDead(pid)).toBe(true)
			expect(liveRunProcessPids()).not.toContain(pid)
		} finally {
			await hang.fixture.dispose()
		}
	}, 30_000)

	test('ends the hook through dispose() when no run signal is given', async () => {
		const hang = hangWorkspace('dispose-signal')
		const tools = toolFixture({ write: () => 'wrote' })
		const service = hang.fixture.service.toolService({ inner: tools.service })
		const started = Date.now()
		const call = service.call('write', { path: 'a.ts' })
		const pid = Number(await readWhenWritten(hang.pidFile))
		// The runtime-scoped cancel: every session event runs without a run of its
		// own, so this is the signal those hooks get.
		await hang.fixture.dispose()
		const result = await call
		const elapsed = Date.now() - started

		expect(result).toBe('wrote')
		expect(elapsed).toBeLessThan(10_000)
		expect(hang.fixture.runs[0]?.outcome).toBe('cancelled')
		expect(await waitForDead(pid)).toBe(true)
	}, 30_000)
})
