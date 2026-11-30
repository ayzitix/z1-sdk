/**
 * A server that dies in the middle of a call (§C.5, §D.6).
 *
 * The rule this pins: a dead server is a tool result, not a failed run. The
 * pending call rejects with `E_EXIT` and quotes the last stderr line and the
 * exit code, the catalog is marked dirty, a call inside the backoff window fails
 * fast, and after five consecutive failures the supervisor stops trying.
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
  root = await temporaryDirectory('dies')
})

afterAll(async () => {
  await removeDirectory(root)
})

const TOOLS = [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }]

function dies(directory: string, extra: Record<string, unknown> = {}) {
  const stub = writeStub(directory, {
    tools: TOOLS,
    callStderr: 'TypeError: Cannot read properties of undefined',
    callExit: 3,
    ...extra,
  })
  return {
    stub,
    config: configFor(directory, {
      s: {
        type: 'stdio',
        command: stub.command,
        args: stub.args,
        env: stubEnv(directory),
      },
    }),
  }
}

test('a mid-call death quotes the exit code and the stderr line, and marks the catalog dirty', async () => {
  const directory = join(root, 'a')
  const { config } = dies(directory)
  let clock = Date.now()
  const harness = harnessFor(config, { now: () => clock })
  try {
    expect(await harness.tools.list()).toHaveLength(1)

    let message = ''
    try {
      await harness.tools.call('mcp.s.echo', {})
      throw new Error('the call was expected to fail')
    } catch (error) {
      message = textOf(error)
    }
    expect(message).toContain('mcp.s.echo failed: server "s" exited (code 3) before answering tools/call')
    expect(message).toContain('TypeError: Cannot read properties of undefined')
    expect(harness.supervisor.statuses()[0]?.failures).toBe(1)
    expect(harness.supervisor.statuses()[0]?.lastError).toContain('exited (code 3)')

    // The catalog is dirty, but a list inside the window serves the retained one
    // without spawning; after the window the restarted child re-lists.
    expect(await harness.tools.list()).toHaveLength(1)
    expect(harness.supervisor.statuses()[0]?.spawns).toBe(1)
    clock += 31_000
    expect(await harness.tools.list()).toHaveLength(1)
    expect(harness.supervisor.statuses()[0]?.spawns).toBe(2)
  } finally {
    await harness.dispose()
  }
})

test('a call inside the window fails fast with E_RESTARTING, and five failures end in E_GAVE_UP', async () => {
  const directory = join(root, 'b')
  const { config } = dies(directory)
  let clock = Date.now()
  const harness = harnessFor(config, { now: () => clock })
  try {
    await harness.tools.list()
    await expect(harness.tools.call('mcp.s.echo', {})).rejects.toThrow(/exited \(code 3\)/)

    // Inside the window: no wait, and the remaining seconds are in the message.
    let restarting = ''
    try {
      await harness.tools.call('mcp.s.echo', {})
    } catch (error) {
      restarting = textOf(error)
    }
    expect(restarting).toContain('server "s" is restarting after 1 failed start (next attempt in 1 s)')

    // Four more deaths, each after the window opens: the fifth is the last.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      clock += 31_000
      await harness.tools.list()
      await harness.tools.call('mcp.s.echo', {}).catch(() => undefined)
    }
    const status = harness.supervisor.statuses()[0]
    expect(status?.failures).toBe(5)
    expect(status?.state).toBe('failed')

    clock += 31_000
    let gaveUp = ''
    try {
      await harness.tools.call('mcp.s.echo', {})
    } catch (error) {
      gaveUp = textOf(error)
    }
    expect(gaveUp).toContain('server "s" failed 5 times in a row and was not restarted')
    expect(gaveUp).toContain('run "z1 mcp test s"')
    // No sixth spawn: only a new process or an explicit probe resets the counter.
    expect(harness.supervisor.statuses()[0]?.spawns).toBe(5)
  } finally {
    await harness.dispose()
  }
}, 20_000)

test('one good call resets the failure counter', async () => {
  const directory = join(root, 'c')
  const { config } = dies(directory, { dieOnce: true })
  let clock = Date.now()
  const harness = harnessFor(config, { now: () => clock })
  try {
    await harness.tools.list()
    await expect(harness.tools.call('mcp.s.echo', {})).rejects.toThrow(/exited \(code 3\)/)
    expect(harness.supervisor.statuses()[0]?.failures).toBe(1)

    clock += 31_000
    // The restarted child answers normally: a start is not proof, a call is.
    expect(await harness.tools.call('mcp.s.echo', {})).toBe('ok echo')
    expect(harness.supervisor.statuses()[0]?.failures).toBe(0)
  } finally {
    await harness.dispose()
  }
})
