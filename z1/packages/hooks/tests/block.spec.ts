/**
 * What a blocked call leaves the model with (§B.7).
 *
 * A `PreToolUse` deny is an ordinary tool error: `z1.tool.call` catches the throw
 * and returns `{ result: { error }, isError: true }`, and `z1.core.message`
 * JSON-stringifies that object — so the tool message is exactly one sentence
 * wrapped in the envelope `z1.tool.call` already produces. The first test
 * therefore runs a real graph rather than calling the decorator directly: the
 * string the model reads is the assertion, not an intermediate value.
 *
 * The second test is §B.4's redaction rule. `stderr` is empty, so the reason is
 * the literal `no reason given`, and the hook's own command line appears nowhere
 * in the result — a command line can carry `curl -u user:pass`, and redacting
 * that is a blocklist, so the index (`PreToolUse[1]`) identifies the hook
 * instead of the command.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { GraphDocument, GraphEdge, GraphNode } from '@z1/graph'
import type { Json } from '@z1/node'
import { createBuiltinRegistry } from '@z1/nodes'
import { createMockRuntimeServices, runGraph } from '@z1/runtime'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { loadFile } from './fixtures.ts'
import {
	argvHook,
	hooksDocument,
	removeDirectory,
	serviceFor,
	temporaryDirectory,
	toolFixture,
	writeScript,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
	root = await temporaryDirectory('block')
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

/** `z1.tool.call` → `z1.core.message(role: tool)` → output: the message itself. */
function toolMessageGraph(name: string, args: Json): GraphDocument {
	return {
		schemaVersion: 1,
		id: 'hook-block',
		nodes: [
			node('name', 'z1.core.const', { value: name }),
			node('args', 'z1.core.const', { value: args }),
			node('call', 'z1.tool.call'),
			node('message', 'z1.core.message', { role: 'tool' }),
			node('out', 'z1.core.output', { port: 'message' }),
		],
		edges: [
			data('d1', 'name', 'value', 'call', 'name'),
			data('d2', 'args', 'value', 'call', 'args'),
			data('d3', 'call', 'result', 'message', 'content'),
			data('d4', 'message', 'message', 'out', 'value'),
		],
	}
}

interface Guard {
	readonly workspace: string
	readonly script: string
	readonly lines: string[]
	readonly runs: ReturnType<typeof serviceFor>['runs']
	readonly service: ReturnType<typeof serviceFor>['service']
	dispose(): Promise<void>
}

/** A workspace with one `write|edit` guard that runs `body`. */
function guardWorkspace(label: string, body: string): Guard {
	const workspace = join(root, label)
	mkdirSync(workspace, { recursive: true })
	const script = writeScript(workspace, 'guard.mjs', body)
	const file = join(workspace, 'hooks.json')
	writeFileSync(
		file,
		JSON.stringify(
			hooksDocument({ PreToolUse: [{ matcher: 'write|edit', hooks: [argvHook(script)] }] }),
		),
		'utf8',
	)
	const fixture = serviceFor(loadFile({ workspace, file }), { workspace })
	return {
		workspace,
		script,
		lines: fixture.lines,
		runs: fixture.runs,
		service: fixture.service,
		dispose: fixture.dispose,
	}
}

/** The `content` of the one message the graph produced. */
async function toolMessage(guard: Guard, name: string, args: Json): Promise<{ content: string; called: number }> {
	const tools = toolFixture({ [name]: () => 'wrote 41 lines to src/uploader.ts' })
	const services = { ...createMockRuntimeServices(), tools: guard.service.toolService({ inner: tools.service }) }
	const result = await runGraph({
		graph: toolMessageGraph(name, args),
		registry: createBuiltinRegistry(),
		services,
	})
	const message = result.outputs['message'] as { content?: unknown } | undefined
	return { content: String(message?.content ?? ''), called: tools.calls.length }
}

describe('a PreToolUse deny', () => {
	test('leaves the tool uncalled and the model with exactly the documented error string', async () => {
		const guard = guardWorkspace(
			'reason',
			["process.stderr.write('refusing edits under src/migrations\\n')", 'process.exit(2)', ''].join(
				'\n',
			),
		)
		try {
			const { content, called } = await toolMessage(guard, 'write', {
				path: 'src/migrations/1.sql',
			})
			expect(called).toBe(0)
			expect(content).toBe(
				'{"error":"tool \\"write\\" was blocked by a PreToolUse hook (PreToolUse[1]): refusing edits under src/migrations"}',
			)
		} finally {
			await guard.dispose()
		}
	})
})

describe('a PreToolUse deny with nothing on stderr', () => {
	test('reports no reason given, and the hook command appears nowhere in the tool result', async () => {
		const guard = guardWorkspace('silent', 'process.exit(2)\n')
		try {
			const { content, called } = await toolMessage(guard, 'write', { path: 'src/a.ts' })
			expect(called).toBe(0)
			expect(content).toBe(
				'{"error":"tool \\"write\\" was blocked by a PreToolUse hook (PreToolUse[1]): no reason given"}',
			)
			// Neither the executable nor the script name is quoted, and neither is the
			// configured command line itself.
			expect(content).not.toContain('guard.mjs')
			expect(content).not.toContain(guard.script)
			expect(content).not.toContain(process.execPath)
		} finally {
			await guard.dispose()
		}
	})
})
