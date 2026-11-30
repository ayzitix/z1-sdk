/**
 * The approval broker (§E.1, §E.2).
 *
 * One call site, one decision shape: `{ action: 'tool.call', target:
 * 'mcp.<server>.<tool>' }`, asked after the catalog check and before any byte
 * goes to the server, never cached. A `readOnlyHint: true` tool with no
 * `destructiveHint: true` does not ask under the default policy — the hints only
 * choose whether a person is asked, never what the process may do.
 */

import { join } from 'node:path'

import { afterAll, beforeAll, expect, test } from 'vitest'

import type { ApprovalRequest } from '@z1/node'

import { needsApproval, type McpToolEntry } from '../src/index.ts'
import {
  configFor,
  recordingApproval,
  removeDirectory,
  stubEnv,
  temporaryDirectory,
  textOf,
  writeStub,
} from './fixtures.ts'
import { createMcpServers } from '../src/servers.ts'

let root: string

beforeAll(async () => {
  root = await temporaryDirectory('approval')
})

afterAll(async () => {
  await removeDirectory(root)
})

const READ_ONLY = {
  name: 'read',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false },
}
const DESTRUCTIVE = {
  name: 'write',
  inputSchema: { type: 'object', properties: {} },
  annotations: { destructiveHint: true },
}
const PLAIN = { name: 'plain', inputSchema: { type: 'object', properties: {} } }

const TOOLS = [READ_ONLY, DESTRUCTIVE, PLAIN]

interface Run {
  requests: ApprovalRequest[]
  call(name: string): Promise<{ value?: unknown; error?: string }>
  spawns: () => number
  dispose(): Promise<void>
}

async function setup(
  label: string,
  options: { approval?: string; decision?: 'allowed-once' | 'rejected' | 'cancelled' } = {},
): Promise<Run> {
  const directory = join(root, label)
  const stub = writeStub(directory, { tools: TOOLS })
  const config = configFor(directory, {
    s: {
      type: 'stdio',
      command: stub.command,
      args: stub.args,
      env: stubEnv(directory),
      ...(options.approval === undefined ? {} : { approval: options.approval }),
    },
  })
  const approval = recordingApproval(options.decision ?? 'allowed-once')
  const supervisor = createMcpServers({ config, env: process.env, idleMs: 0 })
  const tools = supervisor.toolService({
    inner: {
      async list() {
        return []
      },
      async call(name) {
        throw new Error(`no inner tool ${name}`)
      },
    },
    approval,
    artifacts: { async put() { return 'hash' }, async get() { return new Uint8Array() } },
  })
  await tools.list()
  return {
    requests: approval.requests,
    spawns: () => supervisor.statuses()[0]?.spawns ?? 0,
    async call(name) {
      try {
        return { value: await tools.call(name, { path: 'a.txt' }) }
      } catch (error) {
        return { error: textOf(error) }
      }
    },
    dispose: async () => {
      await supervisor.dispose()
    },
  }
}

test('a read-only tool asks nothing under the default policy', async () => {
  const run = await setup('readonly')
  try {
    expect(await run.call('mcp.s.read')).toEqual({ value: 'ok read' })
    expect(run.requests).toEqual([])
  } finally {
    await run.dispose()
  }
})

test('a destructive tool asks once, with the documented request shape', async () => {
  const run = await setup('destructive')
  try {
    expect((await run.call('mcp.s.write')).value).toBe('ok write')
    expect(run.requests).toHaveLength(1)
    const request = run.requests[0]
    expect(request?.action).toBe('tool.call')
    expect(request?.target).toBe('mcp.s.write')
    expect(request?.reason).toBe('MCP server "s" tool "write" is annotated destructive')
    expect((request?.preview as Record<string, unknown>)['server']).toBe('s')
    expect((request?.preview as Record<string, unknown>)['tool']).toBe('write')
  } finally {
    await run.dispose()
  }
})

test('a rejection is E_REJECTED, and the server never saw the call', async () => {
  const run = await setup('rejected', { decision: 'rejected' })
  try {
    const result = await run.call('mcp.s.write')
    expect(result.error).toContain('mcp.s.write was rejected by the approval broker (action tool.call)')
    expect(result.error).toContain('set "approval": "never" for server "s"')
    // The catalog was read once, at `list()`; the refused call spawned nothing.
    expect(run.spawns()).toBe(1)
  } finally {
    await run.dispose()
  }
})

test('"never" asks nothing, even for a destructive tool', async () => {
  const run = await setup('never', { approval: 'never' })
  try {
    expect((await run.call('mcp.s.write')).value).toBe('ok write')
    expect(run.requests).toEqual([])
  } finally {
    await run.dispose()
  }
})

test('"always" asks even for a read-only tool, and two calls ask twice', async () => {
  const run = await setup('always', { approval: 'always' })
  try {
    expect((await run.call('mcp.s.read')).value).toBe('ok read')
    expect((await run.call('mcp.s.read')).value).toBe('ok read')
    // No cache: `allowed-once` has no "always" sibling.
    expect(run.requests).toHaveLength(2)
    expect(run.requests.map((request) => request.target)).toEqual(['mcp.s.read', 'mcp.s.read'])
  } finally {
    await run.dispose()
  }
})

test('a tool with no annotations asks under the default policy', async () => {
  const run = await setup('plain')
  try {
    expect((await run.call('mcp.s.plain')).value).toBe('ok plain')
    expect(run.requests).toHaveLength(1)
  } finally {
    await run.dispose()
  }
})

test('needsApproval is the whole table', () => {
  const entry = (annotations: Record<string, boolean>): McpToolEntry => ({
    raw: 'x',
    publicName: 'mcp.s.x',
    schema: { name: 'mcp.s.x', parameters: { type: 'object' } },
    annotations,
  })
  expect(needsApproval('never', entry({}))).toBe(false)
  expect(needsApproval('always', entry({ readOnlyHint: true }))).toBe(true)
  expect(needsApproval('annotations', entry({ readOnlyHint: true }))).toBe(false)
  expect(needsApproval('annotations', entry({ readOnlyHint: true, destructiveHint: true }))).toBe(true)
  expect(needsApproval('annotations', entry({ readOnlyHint: false }))).toBe(true)
  expect(needsApproval('annotations', entry({ destructiveHint: true }))).toBe(true)
  expect(needsApproval('annotations', undefined)).toBe(true)
})
