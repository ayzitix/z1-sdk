/**
 * The two seams the runtime owns (§D.1, §C.1).
 *
 * **The gate is outside the decorator.** `RunOptions.tools` is enforced by
 * `gateToolService` around whatever service a run was given, so a name the run
 * does not advertise is rejected before the hook layer is reached: no hook runs,
 * none is recorded, and no config file can make the name available. That is the
 * half of "outermost" that matters — the decorator is *part of the service*.
 *
 * **One hook pair per call, and a budget.** A module's `call()` sees exactly one
 * `PreToolUse` and one `PostToolUse` per call — no double-firing through
 * `z1.tool.call` or a graph step — and the turn's 100-run budget stops new hooks
 * rather than failing a call. The budget is asserted with a small override, so
 * the test does not spawn a hundred children to prove arithmetic; the default is
 * asserted as a constant beside it.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { GraphDocument, GraphEdge, GraphNode } from '@z1/graph'
import type { Json } from '@z1/node'
import { createBuiltinRegistry } from '@z1/nodes'
import { createMockRuntimeServices, runGraph } from '@z1/runtime'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { HOOK_MAX_RUNS_PER_TURN, HookBudget, createHooksService } from '../src/index.ts'
import type { HookRunEntry } from '../src/index.ts'
import {
	argvHook,
	hookLines,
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
	root = await temporaryDirectory('wiring')
})

afterAll(async () => {
	await removeDirectory(root)
})

function node(id: string, type: string, config: unknown = {}): GraphNode {
	return { id, type, version: '1.0.0', config: config as Json, position: { x: 0, y: 0 } }
}

function data(id: string, from: string, fromPort: string, to: string, toPort: string): GraphEdge {
	return { id, kind: 'data', from: { node: from, port: fromPort }, to: { node: to, port: toPort } }
}

function callGraph(name: string): GraphDocument {
	return {
		schemaVersion: 1,
		id: 'hook-wiring',
		nodes: [
			node('name', 'z1.core.const', { value: name }),
			node('args', 'z1.core.const', { value: { path: 'a.ts' } }),
			node('call', 'z1.tool.call'),
			node('out', 'z1.core.output', { port: 'result' }),
		],
		edges: [
			data('d1', 'name', 'value', 'call', 'name'),
			data('d2', 'args', 'value', 'call', 'args'),
			data('d3', 'call', 'result', 'out', 'value'),
		],
	}
}

/** A hook that appends `<event> <toolCallId>` per run, so a pair is visible. */
function pairScript(workspace: string, log: string): string {
	return writeScript(
		workspace,
		'pair.mjs',
		[
			"import { appendFileSync } from 'node:fs'",
			`appendFileSync(${JSON.stringify(log)}, process.env.Z1_HOOK_EVENT + ' ' + (process.env.Z1_TOOL_CALL_ID ?? '') + '\\n')`,
			'',
		].join('\n'),
	)
}

describe('the decorator seam', () => {
	test('an unadvertised name is refused before any hook runs, and a call sees one hook pair under the budget', async () => {
		const workspace = join(root, 'wiring')
		mkdirSync(workspace, { recursive: true })
		const log = join(workspace, 'pairs.log')
		writeFileSync(log, '', 'utf8')
		const script = pairScript(workspace, log)
		const file = join(workspace, 'hooks.json')
		writeFileSync(
			file,
			JSON.stringify(
				hooksDocument({
					PreToolUse: [{ matcher: 'echo', hooks: [argvHook(script)] }],
					PostToolUse: [{ matcher: 'echo', hooks: [argvHook(script)] }],
				}),
			),
			'utf8',
		)

		// --- the gate is outside the decorator -------------------------------
		const tools = toolFixture({ echo: () => 'ok echo' }, ['echo'])
		const gatedFixture = serviceFor(loadFile({ workspace, file }), { workspace })
		try {
			const decorated = gatedFixture.service.toolService({
				inner: tools.service,
				context: { runId: 'run-wire' },
			})
			const result = await runGraph({
				graph: callGraph('write'),
				registry: createBuiltinRegistry(),
				services: { ...createMockRuntimeServices(), tools: decorated },
				// The run advertises one name; `write` is outside it.
				tools: ['echo'],
			})
			expect(result.status).toBe('completed')
			expect(result.outputs['result']).toEqual({ error: 'tool "write" is not available in this run' })
			expect(gatedFixture.runs).toEqual([])
			expect(tools.calls).toHaveLength(0)
			expect(readFileSync(log, 'utf8')).toBe('')
		} finally {
			await gatedFixture.dispose()
		}

		// --- one pair per call ----------------------------------------------
		const pairFixture = serviceFor(loadFile({ workspace, file }), { workspace })
		try {
			const service = pairFixture.service.toolService({
				inner: tools.service,
				context: { runId: 'run-wire' },
			})
			await service.call('echo', { text: 'one' })
			await service.call('echo', { text: 'two' })
			expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
				'PreToolUse run-wire/tool/1',
				'PostToolUse run-wire/tool/1',
				'PreToolUse run-wire/tool/2',
				'PostToolUse run-wire/tool/2',
			])
		} finally {
			await pairFixture.dispose()
		}

		// --- the budget ------------------------------------------------------
		expect(HOOK_MAX_RUNS_PER_TURN).toBe(100)
		const budget = new HookBudget({ maxRuns: 3 })
		const lines: string[] = []
		const runs: HookRunEntry[] = []
		const budgeted = createHooksService({
			config: loadFile({ workspace, file }),
			workspace,
			budget,
			log: (line) => lines.push(line),
			onRun: (entry) => runs.push(entry),
		})
		const budgetTools = toolFixture({ echo: () => 'ok echo' }, ['echo'])
		try {
			const service = budgeted.toolService({
				inner: budgetTools.service,
				context: { runId: 'run-budget' },
			})
			// Two hooks per call, five calls, three runs of budget: the calls all still
			// happen — the budget costs hooks, never tool calls.
			for (let call = 0; call < 5; call += 1) await service.call('echo', { text: String(call) })
			expect(budget.runs).toBe(3)
			expect(budgetTools.calls).toHaveLength(5)
			// Three hooks ran; the seven behind the spent budget were never started, so
			// they are absent from the run record rather than failures in it.
			expect(runs.map((entry) => entry.outcome)).toEqual(['consulted', 'consulted', 'consulted'])
			expect(hookLines(lines)).toEqual([
				'hooks · budget for this turn is spent (3 runs); no more hooks until the next turn',
			])
		} finally {
			await budgeted.dispose()
		}
	})
})
