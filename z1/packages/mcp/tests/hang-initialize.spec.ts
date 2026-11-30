/**
 * A server that reads stdin and never answers (§B.5).
 *
 * Two things are asserted, and they are the whole point of the deadline: the
 * message names the timeout and what was done about it, and a second attempt
 * inside the backoff window does not spawn — a turn must never block on a server
 * known to be dying.
 */

import { join } from 'node:path'

import { afterAll, beforeAll, expect, test } from 'vitest'

import { McpSession } from '../src/index.ts'
import {
  configFor,
  harnessFor,
  removeDirectory,
  stubEnv,
  temporaryDirectory,
  writeStub,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
  root = await temporaryDirectory('hang')
})

afterAll(async () => {
  await removeDirectory(root)
})

test('initialize times out with the §B.5 message and kills the child', async () => {
  const directory = join(root, 'a')
  const stub = writeStub(directory, { initHang: true })
  const config = configFor(directory, {
    s: {
      type: 'stdio',
      command: stub.command,
      args: stub.args,
      env: stubEnv(directory),
      timeouts: { startMs: 300 },
    },
  })
  const spec = config.servers.get('s')

  await expect(McpSession.open({ spec: spec! })).rejects.toThrow(
    'mcp: server "s" did not answer initialize within 300 ms; killed it (SIGTERM, then SIGKILL after 1000 ms).',
  )
  expect(stub.spawns()).toBe(1)
  expect(stub.ofType('initialized')).toHaveLength(0)
})

test('one failure, no respawn inside the window, a respawn after it', async () => {
  const directory = join(root, 'b')
  const stub = writeStub(directory, { initHang: true })
  const config = configFor(directory, {
    s: {
      type: 'stdio',
      command: stub.command,
      args: stub.args,
      env: stubEnv(directory),
      timeouts: { startMs: 300 },
    },
  })
  const harness = harnessFor(config)
  try {
    // An inventory probe never throws, and a server that never answered has no
    // catalog to retain.
    expect(await harness.tools.list()).toEqual([])

    const first = harness.supervisor.statuses()[0]
    expect(first?.state).toBe('failed')
    expect(first?.failures).toBe(1)
    expect(first?.spawns).toBe(1)
    expect(first?.lastError).toContain('did not answer initialize within 300 ms')
    expect(stub.spawns()).toBe(1)

    // Inside the window: no spawn at all.
    await harness.tools.list()
    expect(harness.supervisor.statuses()[0]?.spawns).toBe(1)
    expect(stub.spawns()).toBe(1)

    // The first failure waits one second; after it, a spawn is attempted again.
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    await harness.tools.list()
    expect(harness.supervisor.statuses()[0]?.spawns).toBe(2)
    expect(stub.spawns()).toBe(2)
    expect(harness.supervisor.statuses()[0]?.failures).toBe(2)
  } finally {
    await harness.dispose()
  }
}, 15_000)

test('a tools/list timeout keeps the child, because a slow list is just slow', async () => {
  const directory = join(root, 'c')
  const stub = writeStub(directory, { tools: [{ name: 'echo' }], listHang: true })
  const config = configFor(directory, {
    s: {
      type: 'stdio',
      command: stub.command,
      args: stub.args,
      env: stubEnv(directory),
      timeouts: { listMs: 200 },
    },
  })
  const harness = harnessFor(config)
  try {
    expect(await harness.tools.list()).toEqual([])
    const status = harness.supervisor.statuses()[0]
    expect(status?.lastError).toContain('did not answer tools/list within 200 ms; the server is still running')
    // The child is kept: `tools/list` expiring is not a reason to kill a server
    // that may simply be slow.
    expect(status?.state).toBe('ready')
    expect(status?.pid).toBeDefined()
    expect(status?.failures).toBe(0)
  } finally {
    await harness.dispose()
  }
})
