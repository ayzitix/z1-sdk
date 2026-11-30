/**
 * When a child exists (§D.2, §D.4).
 *
 * Nothing spawns at construction; two concurrent cold calls of the same server
 * await one spawn; an idle child is stopped and restarted on the next call; a
 * `lifecycle: "run"` server stops with the last run that used it and not before;
 * and `dispose()` is idempotent and leaves no pid behind.
 */

import { join } from 'node:path'

import { liveRunProcessPids } from '@z1/node-host'
import { afterAll, beforeAll, expect, test } from 'vitest'

import {
  alive,
  configFor,
  harnessFor,
  removeDirectory,
  stubEnv,
  temporaryDirectory,
  waitFor,
  writeStub,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
  root = await temporaryDirectory('lifecycle')
})

afterAll(async () => {
  await removeDirectory(root)
})

const TOOLS = [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }]

test('nothing spawns at construction, and two concurrent lists share one spawn', async () => {
  const directory = join(root, 'a')
  const stub = writeStub(directory, { tools: TOOLS })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    expect(stub.spawns()).toBe(0)
    expect(harness.supervisor.statuses()[0]?.state).toBe('stopped')

    await Promise.all([harness.tools.list(), harness.tools.list(), harness.tools.list()])
    expect(stub.spawns()).toBe(1)
    expect(stub.ofType('recv').filter((entry) => {
      const message = entry['message'] as { method?: string } | undefined
      return message?.method === 'initialize'
    })).toHaveLength(1)
  } finally {
    await harness.dispose()
  }
})

test('the pid is in the host child registry while it lives, and gone after dispose', async () => {
  const directory = join(root, 'b')
  const stub = writeStub(directory, { tools: TOOLS })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  await harness.tools.list()
  const pid = harness.supervisor.statuses()[0]?.pid
  expect(pid).toBeDefined()
  expect(liveRunProcessPids()).toContain(pid)

  await harness.dispose()
  expect(liveRunProcessPids()).not.toContain(pid)
  await waitFor(() => !alive(pid), 'the child to exit')
  // Idempotent: a second dispose neither throws nor changes anything.
  await harness.dispose()
  expect(harness.supervisor.statuses()[0]?.state).toBe('stopped')
})

test('an idle child is stopped and the next call restarts it', async () => {
  const directory = join(root, 'c')
  const stub = writeStub(directory, { tools: TOOLS })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config, { idleMs: 150 })
  try {
    await harness.tools.list()
    const pid = harness.supervisor.statuses()[0]?.pid
    expect(pid).toBeDefined()

    await waitFor(
      () => harness.supervisor.statuses()[0]?.state === 'stopped',
      'the idle stop',
      3_000,
    )
    expect(alive(pid)).toBe(false)
    // The catalog is retained: a second list costs no spawn.
    expect(await harness.tools.list()).toHaveLength(1)
    expect(stub.spawns()).toBe(1)

    expect(await harness.tools.call('mcp.s.echo', {})).toBe('ok echo')
    expect(stub.spawns()).toBe(2)
  } finally {
    await harness.dispose()
  }
}, 10_000)

test('a lifecycle "run" server stops with its last run and not before', async () => {
  const directory = join(root, 'd')
  const stub = writeStub(directory, { tools: TOOLS })
  const config = configFor(directory, {
    s: {
      type: 'stdio',
      command: stub.command,
      args: stub.args,
      env: stubEnv(directory),
      lifecycle: 'run',
    },
  })
  const harness = harnessFor(config)
  try {
    harness.supervisor.reconcile('run-1')
    harness.supervisor.reconcile('run-2')
    const one = harness.supervisor.toolService({
      inner: { async list() { return [] }, async call() { return null } },
      approval: { async request() { return 'allowed-once' as const } },
      artifacts: { async put() { return 'h' }, async get() { return new Uint8Array() } },
      runId: 'run-1',
    })
    const two = harness.supervisor.toolService({
      inner: { async list() { return [] }, async call() { return null } },
      approval: { async request() { return 'allowed-once' as const } },
      artifacts: { async put() { return 'h' }, async get() { return new Uint8Array() } },
      runId: 'run-2',
    })

    await one.list()
    await one.call('mcp.s.echo', {})
    await two.call('mcp.s.echo', {})
    const pid = harness.supervisor.statuses()[0]?.pid
    expect(pid).toBeDefined()

    // One owner left: the child stays.
    harness.supervisor.reconcile('run-1', 'end')
    expect(alive(pid)).toBe(true)
    expect(harness.supervisor.statuses()[0]?.state).toBe('ready')

    // The last owner is gone: it stops.
    harness.supervisor.reconcile('run-2', 'end')
    await waitFor(
      () => harness.supervisor.statuses()[0]?.state === 'stopped',
      'the run-end stop',
      3_000,
    )
    expect(alive(pid)).toBe(false)
  } finally {
    await harness.dispose()
  }
}, 10_000)

test('a session server is untouched by a run ending', async () => {
  const directory = join(root, 'e')
  const stub = writeStub(directory, { tools: TOOLS })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    harness.supervisor.reconcile('run-1')
    await harness.tools.list()
    await harness.tools.call('mcp.s.echo', {})
    const pid = harness.supervisor.statuses()[0]?.pid

    harness.supervisor.reconcile('run-1', 'end')
    expect(alive(pid)).toBe(true)
    expect(harness.supervisor.statuses()[0]?.state).toBe('ready')
  } finally {
    await harness.dispose()
  }
})
