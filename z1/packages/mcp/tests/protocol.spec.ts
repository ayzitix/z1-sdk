/**
 * The parts of JSON-RPC a real server does not always get right (§B.4, §B.6).
 *
 * A banner on stdout, a response nobody asked for, two responses out of order, a
 * request *from* the server: none of these may kill a working connection, and
 * the two the client must answer (`ping` yes, `sampling/createMessage` no) are
 * what `capabilities: {}` promised.
 */

import { join } from 'node:path'

import { afterAll, beforeAll, expect, test } from 'vitest'

import type { Json } from '@z1/node'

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
  root = await temporaryDirectory('protocol')
})

afterAll(async () => {
  await removeDirectory(root)
})

const TOOLS = [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }]

test('a non-JSON line on stdout is skipped and the connection still works', async () => {
  const directory = join(root, 'banner')
  const stub = writeStub(directory, { tools: TOOLS, banner: 'npm notice some banner nobody asked for' })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    expect(await harness.tools.list()).toHaveLength(1)
    expect(await harness.tools.call('mcp.s.echo', {})).toBe('ok echo')
  } finally {
    await harness.dispose()
  }
})

test('a response with an unknown id is dropped, and the handshake is unaffected', async () => {
  const directory = join(root, 'stray')
  const stub = writeStub(directory, { tools: TOOLS, strayResponse: true })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    expect(await harness.tools.list()).toHaveLength(1)
    expect(harness.supervisor.statuses()[0]?.state).toBe('ready')
  } finally {
    await harness.dispose()
  }
})

test('two calls answered out of order each resolve with their own result', async () => {
  const directory = join(root, 'order')
  const stub = writeStub(directory, { tools: TOOLS, reverseCalls: true })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    await harness.tools.list()
    const [first, second] = await Promise.all([
      harness.tools.call('mcp.s.echo', {}),
      harness.tools.call('mcp.s.echo', {}),
    ])
    // `initialize` is id 1 and `tools/list` is id 2, so the two calls are 3 and 4.
    expect([first, second].sort()).toEqual(['call:3', 'call:4'])
  } finally {
    await harness.dispose()
  }
})

test('ping is answered with an empty result and sampling is refused with -32601', async () => {
  const directory = join(root, 'server-requests')
  const stub = writeStub(directory, {
    tools: TOOLS,
    pingFromServer: true,
    samplingFromServer: true,
  })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    await harness.tools.list()

    const responses = stub
      .ofType('response')
      .map((entry) => entry['message'] as Record<string, Json>)
    const ping = responses.find((message) => message['id'] === 555)
    expect(ping).toEqual({ jsonrpc: '2.0', id: 555, result: {} })

    const sampling = responses.find((message) => message['id'] === 556)
    expect(sampling?.['error']).toEqual({ code: -32601, message: 'method not found' })
    expect(sampling?.['result']).toBeUndefined()
  } finally {
    await harness.dispose()
  }
})

test('notifications/tools/list_changed marks the catalog dirty, so the next list re-reads it', async () => {
  const directory = join(root, 'list-changed')
  const stub = writeStub(directory, {
    tools: TOOLS,
    listChangedAfterList: true,
  })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    expect(await harness.tools.list()).toHaveLength(1)
    expect(stub.ofType('list')).toHaveLength(1)

    // The stub sends the notification 20 ms after answering the first list.
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(await harness.tools.list()).toHaveLength(1)
    expect(stub.ofType('list')).toHaveLength(2)
  } finally {
    await harness.dispose()
  }
})

test('a cached catalog costs no round trip', async () => {
  const directory = join(root, 'cache')
  const stub = writeStub(directory, { tools: TOOLS })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    await harness.tools.list()
    await harness.tools.list()
    await harness.tools.list()
    expect(stub.ofType('list')).toHaveLength(1)
  } finally {
    await harness.dispose()
  }
})

test('a paginated tools/list is read to the last page, and every tool survives', async () => {
  const directory = join(root, 'pages')
  const stub = writeStub(directory, {
    toolPages: [
      [{ name: 'one' }, { name: 'two' }],
      [{ name: 'three' }],
      [{ name: 'four' }],
    ],
  })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    const names = (await harness.tools.list()).map((schema) => schema.name).sort()
    expect(names).toEqual(['mcp.s.four', 'mcp.s.one', 'mcp.s.three', 'mcp.s.two'])
    expect(stub.ofType('list')).toHaveLength(3)
    expect(harness.supervisor.statuses()[0]?.catalogPages).toBe(3)
  } finally {
    await harness.dispose()
  }
})
