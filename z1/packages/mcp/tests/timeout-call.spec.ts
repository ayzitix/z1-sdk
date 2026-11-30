/**
 * A call that never answers (§B.5, §C.5).
 *
 * A `tools/call` that expires is the one deadline that kills: we cannot know
 * whether the call mutated something, and a second call on a half-finished
 * server is worse than a restart. The cancellation is sent first, the answer is
 * still given a second to arrive, and only then is the child stopped.
 */

import { join } from 'node:path'

import { afterAll, beforeAll, expect, test } from 'vitest'

import {
  configFor,
  harnessFor,
  removeDirectory,
  stubEnv,
  temporaryDirectory,
  textOf,
  writeStub,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
  root = await temporaryDirectory('timeout')
})

afterAll(async () => {
  await removeDirectory(root)
})

const TOOLS = [{ name: 'slow', inputSchema: { type: 'object', properties: {} } }]

test('a call timeout sends notifications/cancelled with the request id, then kills', async () => {
  const directory = join(root, 'a')
  const stub = writeStub(directory, { tools: TOOLS, callHang: true })
  const config = configFor(directory, {
    s: {
      type: 'stdio',
      command: stub.command,
      args: stub.args,
      env: stubEnv(directory),
      timeouts: { callMs: 250 },
    },
  })
  const harness = harnessFor(config)
  try {
    await harness.tools.list()
    const pid = harness.supervisor.statuses()[0]?.pid
    expect(pid).toBeDefined()

    let message = ''
    try {
      await harness.tools.call('mcp.s.slow', {})
      throw new Error('the call was expected to time out')
    } catch (error) {
      message = textOf(error)
    }
    expect(message).toContain('mcp.s.slow timed out after 250 ms; sent notifications/cancelled')
    expect(message).toContain('killed server "s"')

    // `initialize` is 1, `tools/list` is 2, so the call is 3.
    const cancelled = stub.ofType('cancelled')
    expect(cancelled).toHaveLength(1)
    expect(cancelled[0]?.['requestId']).toBe(3)

    // The child is gone, and a call now fails fast rather than hanging again.
    const status = harness.supervisor.statuses()[0]
    expect(status?.state).toBe('failed')
    expect(status?.failures).toBe(1)
    expect(status?.pid).toBeUndefined()
  } finally {
    await harness.dispose()
  }
}, 10_000)

test('a late answer inside the grace window cancels the kill', async () => {
  const directory = join(root, 'b')
  // The stub answers 400 ms late: past the 250 ms deadline, inside the
  // one-second grace the cancellation leaves open.
  const stub = writeStub(directory, {
    tools: TOOLS,
    callDelayMs: 400,
    callResult: { content: [{ type: 'text', text: 'late but correct' }] },
  })
  const config = configFor(directory, {
    s: {
      type: 'stdio',
      command: stub.command,
      args: stub.args,
      env: stubEnv(directory),
      timeouts: { callMs: 250 },
    },
  })
  const harness = harnessFor(config)
  try {
    await harness.tools.list()
    expect(await harness.tools.call('mcp.s.slow', {})).toBe('late but correct')
    // The cancellation was sent, the answer still arrived, and nothing was killed.
    expect(stub.ofType('cancelled')).toHaveLength(1)
    expect(harness.supervisor.statuses()[0]?.state).toBe('ready')
    expect(harness.supervisor.statuses()[0]?.failures).toBe(0)
  } finally {
    await harness.dispose()
  }
}, 10_000)
