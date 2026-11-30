/**
 * `mutations` at the MCP boundary (§A.3, §C.6).
 *
 * Two answers, split exactly where `call()` splits. A name shaped
 * `mcp.<server>.<tool>` is answered by a child process z1 does not control: the
 * server's own tool decides what it writes, so the only honest declaration is one
 * `opaque` entry, which a rewind reports as not restorable rather than as a call
 * that changed nothing. Every other name is the inner service's, forwarded entry
 * for entry, because a name that does not parse never reaches a server.
 *
 * No server is spawned: the declaration is decided from the name, which is what
 * makes it usable before dispatch.
 *
 * @module tests/mutations
 */

import { join } from 'node:path'

import type { Json, ToolSchema } from '@z1/node'
import type { ToolMutation, ToolService } from '@z1/runtime'
import { createMockRuntimeServices } from '@z1/runtime'
import { afterAll, beforeAll, expect, test } from 'vitest'

import {
  createMcpToolService,
  type McpCallRequest,
  type McpConfig,
  type McpToolSource,
} from '../src/index.ts'
import { configFor, recordingApproval, removeDirectory, temporaryDirectory } from './fixtures.ts'

let root: string

beforeAll(async () => {
  root = await temporaryDirectory('mutations')
})

afterAll(async () => {
  await removeDirectory(root)
})

/** A declaration with one plain entry and one move, so a dropped field shows. */
const INNER_DECLARED: readonly ToolMutation[] = [
  { path: 'src/a.ts', op: 'write' },
  { path: 'src/b.ts', op: 'move', to: 'src/c.ts' },
]

interface AskingInner extends ToolService {
  readonly asked: Array<{ name: string; args: Json }>
}

/** An inner service that declares an answer and records every question. */
function askingInner(): AskingInner {
  const asked: Array<{ name: string; args: Json }> = []
  const schemas: readonly ToolSchema[] = [
    { name: 'write', description: 'write tool', parameters: { type: 'object' } },
  ]
  return {
    asked,
    list: async () => schemas,
    call: async (name: string) => `inner ${name}`,
    mutations: async (name: string, args: Json) => {
      asked.push({ name, args })
      return INNER_DECLARED
    },
  }
}

/**
 * A supervisor stand-in that fails if anything is spawned or called: the
 * declaration is the decorator's own answer, not the server's.
 */
function sourceOf(config: McpConfig): McpToolSource {
  return {
    config,
    cachedCatalog: () => undefined,
    catalog: async () => undefined,
    call: async (request: McpCallRequest) => {
      throw new Error(`no server may be called here: ${request.publicName}`)
    },
  }
}

/** A decorator with one configured server, so `mcp.s.read_file` names a real one. */
function toolsOver(inner: ToolService): ToolService {
  const config = configFor(join(root, 'ws'), {
    s: { type: 'stdio', command: 'stub-not-spawned', args: [] },
  })
  return createMcpToolService(
    { inner, approval: recordingApproval(), artifacts: createMockRuntimeServices().artifacts },
    sourceOf(config),
  )
}

/** The declaration, or a failure that says this layer cannot answer at all. */
async function declared(
  tools: ToolService,
  name: string,
  args: Json,
): Promise<readonly ToolMutation[]> {
  if (tools.mutations === undefined) throw new Error('the service declares no mutations')
  return await tools.mutations(name, args)
}

test("a name no catalog can produce keeps the inner tool's declaration", async () => {
  const inner = askingInner()
  const tools = toolsOver(inner)
  const args = { path: 'src/a.ts', content: 'x' }

  expect(await declared(tools, 'write', args)).toEqual(INNER_DECLARED)
  // The inner service is asked the same question the call will ask it, so its
  // answer describes the call that happens rather than a neighbouring one.
  expect(inner.asked).toEqual([{ name: 'write', args }])
  // `mcp.foo` has no tool segment: no catalog produces it, so it is `inner`'s.
  expect(await declared(tools, 'mcp.foo', { a: 1 })).toEqual(INNER_DECLARED)
})

test('a name that parses is opaque, whether or not a catalog knows the tool', async () => {
  const inner = askingInner()
  const tools = toolsOver(inner)

  expect(await declared(tools, 'mcp.s.read_file', { path: 'a' })).toEqual([
    { path: '', op: 'opaque' },
  ])
  // No catalog was read in this test at all: an unknown tool on a configured
  // server is still a call the server may have written for, and a name on a
  // server this run does not know is MCP's refusal to make, not its silence.
  expect(await declared(tools, 'mcp.unknown.anything', { path: 'a' })).toEqual([
    { path: '', op: 'opaque' },
  ])
  expect(inner.asked).toEqual([])
})

test('an inner service that cannot declare leaves the other names undeclared', async () => {
  const inner: ToolService = {
    list: async () => [],
    call: async () => 'inner',
  }
  const tools = toolsOver(inner)

  expect(await declared(tools, 'write', { path: 'src/a.ts' })).toEqual([])
  expect(await declared(tools, 'mcp.s.read_file', { path: 'a' })).toEqual([{ path: '', op: 'opaque' }])
})
