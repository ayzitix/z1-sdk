/**
 * `call()` routes exactly what `list()` advertises (§C.6).
 *
 * No child process here: the source is a stub, so these are the two halves of
 * the routing rule on their own. A name that parses as `mcp.<server>.<tool>` is
 * MCP's — a catalog cannot produce anything else, so an unconfigured server or
 * an unknown tool is an error the model reads, never a fallback. Every other
 * name, including `mcp.foo` with no second segment, is `inner`'s, because
 * `list()` advertises the inner row for it.
 */

import { join } from 'node:path'

import { afterAll, beforeAll, expect, test } from 'vitest'

import { createMockRuntimeServices } from '@z1/runtime'
import type { Json, ToolSchema } from '@z1/node'
import type { ToolService } from '@z1/runtime'

import {
  buildCatalog,
  createMcpToolService,
  isMcpError,
  type McpCallRequest,
  type McpCatalog,
  type McpConfig,
  type McpToolSource,
} from '../src/index.ts'
import { configFor, recordingApproval, removeDirectory, temporaryDirectory } from './fixtures.ts'

let root: string

beforeAll(async () => {
  root = await temporaryDirectory('routing')
})

afterAll(async () => {
  await removeDirectory(root)
})

/** One schema with the minimum the prompt builder reads. */
function schema(name: string): ToolSchema {
  return { name, description: `${name} tool`, parameters: { type: 'object' } }
}

interface InnerCall {
  readonly name: string
  readonly args: Json
}

/** An inner service that records what reaches it. */
interface RecordingInner extends ToolService {
  readonly calls: InnerCall[]
}

function recordingInner(names: readonly string[]): RecordingInner {
  const calls: InnerCall[] = []
  return {
    calls,
    async list(): Promise<readonly ToolSchema[]> {
      return names.map(schema)
    },
    async call(name: string, args: Json): Promise<Json> {
      calls.push({ name, args })
      return { by: 'inner', tool: name }
    },
  }
}

interface RecordingSource extends McpToolSource {
  readonly calls: McpCallRequest[]
}

/** A supervisor stand-in: catalogs handed in, calls recorded, nothing spawned. */
function recordingSource(config: McpConfig, catalogs: Record<string, McpCatalog>): RecordingSource {
  const calls: McpCallRequest[] = []
  return {
    config,
    calls,
    cachedCatalog: (server) => catalogs[server],
    catalog: async (server) => catalogs[server],
    async call(request: McpCallRequest): Promise<Json> {
      calls.push(request)
      return { by: 'mcp', tool: request.publicName }
    },
  }
}

function catalogWith(server: string, ...raws: readonly string[]): McpCatalog {
  return buildCatalog({
    server,
    rawTools: raws.map((raw) => ({ name: raw, description: `${raw} tool`, inputSchema: { type: 'object' } })),
    protocolVersion: '2025-11-25',
    serverInfo: { name: server, version: '1.0.0' },
  })
}

/** A decorator over `inner`, with one configured server `s`. */
function toolsOver(inner: ToolService, catalogs: Record<string, McpCatalog>): ToolService {
  const config = configFor(join(root, 'ws'), {
    s: { type: 'stdio', command: 'stub-not-spawned', args: [] },
  })
  return createMcpToolService(
    {
      inner,
      approval: recordingApproval(),
      artifacts: createMockRuntimeServices().artifacts,
    },
    recordingSource(config, catalogs),
  )
}

test('a name with no tool segment is advertised and reaches the inner tool', async () => {
  // An inner module or an installed tool may own `mcp.foo`: no catalog can
  // produce that name, so the listing keeps it and the call has to follow.
  const inner = recordingInner(['mcp.foo', 'read'])
  const tools = toolsOver(inner, { s: catalogWith('s', 'read_file') })

  expect((await tools.list()).map((entry) => entry.name)).toEqual(['mcp.foo', 'read', 'mcp.s.read_file'])
  expect(await tools.call('mcp.foo', { a: 1 })).toEqual({ by: 'inner', tool: 'mcp.foo' })
  expect(inner.calls).toEqual([{ name: 'mcp.foo', args: { a: 1 } }])
})

test('a name that parses is the server’s, and its own row survives a shadowing', async () => {
  const inner = recordingInner(['mcp.s.read_file'])
  const source = recordingSource(
    configFor(join(root, 'ws-parsed'), { s: { type: 'stdio', command: 'stub-not-spawned', args: [] } }),
    { s: catalogWith('s', 'read_file') },
  )
  const tools = createMcpToolService(
    { inner, approval: recordingApproval(), artifacts: createMockRuntimeServices().artifacts },
    source,
  )

  const listed = await tools.list()
  expect(listed.map((entry) => entry.name)).toEqual(['mcp.s.read_file'])
  // The catalog's declaration, not the inner row it shadows.
  expect(listed[0]?.description).not.toBe('mcp.s.read_file tool')

  expect(await tools.call('mcp.s.read_file', { path: 'a' })).toEqual({
    by: 'mcp',
    tool: 'mcp.s.read_file',
  })
  expect(source.calls.map((call) => [call.server, call.raw])).toEqual([['s', 'read_file']])
  expect(inner.calls).toEqual([])
})

test('a name that parses but names no configured server is refused, not forwarded', async () => {
  const inner = recordingInner(['mcp.other.echo'])
  const tools = toolsOver(inner, { s: catalogWith('s', 'read_file') })

  const error = await tools.call('mcp.other.echo', {}).catch((caught: unknown) => caught)

  expect(isMcpError(error)).toBe(true)
  expect((error as Error).message).toContain('no MCP server named "other" is configured')
  expect(inner.calls).toEqual([])
})
