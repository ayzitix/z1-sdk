/**
 * The one place this package meets the runtime (§D.1, §H.2).
 *
 * `createRuntime` builds the supervisor from `mcp.json`, `beginRun` composes the
 * decorator above `env.keys` and the module tools, `RunHandle.dispose()` releases
 * the run, and `close()` stops every child. The static graph gate needs no change:
 * an MCP name is an ordinary name in `list()`, so a run whose `tools` const omits
 * it is refused by `gateToolService` like any other.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { gateToolService } from '@z1/runtime'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { createRuntime, loadRuntimeConfig, type Runtime } from '@z1/bootstrap'

import { liveRunProcessPids } from '@z1/node-host'

import { stubEnv, waitFor, writeStub } from './fixtures.ts'

let root: string
const runtimes: Runtime[] = []

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'z1-mcp-wiring-'))
})

afterAll(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

const TOOLS = [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }]

async function runtimeWithStub(spec: Parameters<typeof writeStub>[1] = {}): Promise<{
  runtime: Runtime
  stub: ReturnType<typeof writeStub>
}> {
  const stubDirectory = join(root, 'stub')
  const stub = writeStub(stubDirectory, { tools: TOOLS, ...spec })
  const mcpFile = join(root, 'mcp.json')
  await writeFile(
    mcpFile,
    JSON.stringify({
      schemaVersion: 1,
      servers: {
        s: {
          type: 'stdio',
          command: stub.command,
          args: stub.args,
          env: stubEnv(stubDirectory),
        },
      },
    }),
    'utf8',
  )
  const runtime = await createRuntime(
    loadRuntimeConfig({
      cwd: root,
      // `Z1_TOOL_CREATOR=0` keeps the inventory to the tools this test is about.
      env: { Z1_MCP_FILE: mcpFile, Z1_TOOL_CREATOR: '0' },
      overrides: {
        dbPath: join(root, 'runs.db'),
        graphsPath: join(root, 'graphs'),
        modulesPath: join(root, 'modules'),
        useMemory: false,
      },
    }),
  )
  runtimes.push(runtime)
  return { runtime, stub }
}

test('the run inventory carries the MCP tool alongside env.keys, and the call works', async () => {
  const { runtime, stub } = await runtimeWithStub()
  const handle = await runtime.beginRun({
    runId: 'run-a',
    approval: { async request() { return 'allowed-once' as const } },
  })
  try {
    const names = (await handle.services.tools.list()).map((schema) => schema.name)
    expect(names).toContain('mcp.s.echo')
    expect(names).toContain('env.keys')

    expect(await handle.services.tools.call('mcp.s.echo', { text: 'hi' })).toBe('ok echo')
    expect(stub.spawns()).toBe(1)
  } finally {
    await handle.dispose()
  }
})

test('a name outside the configured servers throws instead of reaching a server', async () => {
  const { runtime } = await runtimeWithStub()
  const handle = await runtime.beginRun({
    runId: 'run-b',
    approval: { async request() { return 'allowed-once' as const } },
  })
  try {
    await handle.services.tools.list()
    await expect(handle.services.tools.call('mcp.other.echo', {})).rejects.toThrow(
      'unknown tool "mcp.other.echo"; no MCP server named "other" is configured',
    )
  } finally {
    await handle.dispose()
  }
})

test('the static graph gate refuses an MCP name the run does not declare', async () => {
  const { runtime } = await runtimeWithStub()
  const handle = await runtime.beginRun({
    runId: 'run-c',
    approval: { async request() { return 'allowed-once' as const } },
  })
  try {
    await handle.services.tools.list()
    const gated = gateToolService(handle.services.tools, ['env.keys'])
    await expect(gated.call('mcp.s.echo', {})).rejects.toThrow(
      'tool "mcp.s.echo" is not available in this run',
    )
    // The allowlist also decides what the prompt is told.
    expect((await gated.list()).map((schema) => schema.name)).toEqual(['env.keys'])
  } finally {
    await handle.dispose()
  }
})

test('runtime.close() leaves no live MCP child', async () => {
  const { runtime } = await runtimeWithStub()
  const handle = await runtime.beginRun({
    runId: 'run-d',
    approval: { async request() { return 'allowed-once' as const } },
  })
  await handle.services.tools.call('mcp.s.echo', {})
  const pid = runtime.mcp.statuses()[0]?.pid
  expect(pid).toBeDefined()
  expect(liveRunProcessPids()).toContain(pid)

  await handle.dispose()
  await runtime.close()
  await waitFor(() => !liveRunProcessPids().includes(pid!), 'the child to leave the registry', 3_000)
  expect(liveRunProcessPids()).not.toContain(pid)
  expect(runtime.mcp.statuses()[0]?.state).toBe('stopped')
})

test('a broken mcp.json refuses to start the runtime', async () => {
  const broken = join(root, 'broken.json')
  await writeFile(broken, JSON.stringify({ schemaVersion: 1, servers: { 'bad name': {} } }), 'utf8')
  await expect(
    createRuntime(
      loadRuntimeConfig({
        cwd: root,
        env: { Z1_MCP_FILE: broken },
        overrides: {
          dbPath: join(root, 'runs-broken.db'),
          graphsPath: join(root, 'graphs'),
          modulesPath: join(root, 'modules'),
          useMemory: false,
        },
      }),
    ),
  ).rejects.toThrow(/has an invalid name/)
})
