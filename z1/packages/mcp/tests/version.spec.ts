/**
 * The version a server answers (§B.3).
 *
 * There is no retry with a lower date: negotiation is the server's reply. A
 * version this client knows is accepted; a date *newer* than this client is
 * accepted in legacy framing with one warning, because the server accepted our
 * handshake and refusing would break every server released after us; anything
 * older or unparseable is `E_VERSION` and the child is killed.
 */

import { join } from 'node:path'

import { afterAll, beforeAll, expect, test } from 'vitest'

import {
  type StubSpec,
  configFor,
  harnessFor,
  removeDirectory,
  stubEnv,
  temporaryDirectory,
  writeStub,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
  root = await temporaryDirectory('version')
})

afterAll(async () => {
  await removeDirectory(root)
})

const TOOLS = [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }]

/** Probe one stub and return what the probe said, plus the log lines. */
async function probe(label: string, spec: StubSpec): Promise<{
  result: { ok: boolean; protocolVersion?: string; error?: string }
  warnings: string[]
  status: ReturnType<ReturnType<typeof harnessFor>['supervisor']['statuses']>[number]
  spawns: number
}> {
  const directory = join(root, label)
  const stub = writeStub(directory, { tools: TOOLS, ...spec })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const warnings: string[] = []
  const harness = harnessFor(config, {
    log: (level, message) => {
      if (level === 'warn') warnings.push(message)
    },
  })
  try {
    const results = await harness.supervisor.probe('s')
    return {
      result: results[0] ?? { ok: false },
      warnings,
      status: harness.supervisor.statuses()[0]!,
      spawns: stub.spawns(),
    }
  } finally {
    await harness.dispose()
  }
}

test('2024-11-05 is accepted as itself', async () => {
  const { result } = await probe('old', { version: '2024-11-05' })
  expect(result.ok).toBe(true)
  expect(result.protocolVersion).toBe('2024-11-05')
})

test('2026-07-28 is accepted in legacy framing, with one warning line', async () => {
  const { result, warnings } = await probe('newer', { version: '2026-07-28' })
  expect(result.ok).toBe(true)
  expect(result.protocolVersion).toBe('2026-07-28')
  expect(warnings).toContain(
    'mcp: server "s" answered protocol 2026-07-28, which is newer than this client (2025-11-25); continuing with the legacy handshake',
  )
})

test('2023-01-01 is E_VERSION, and the child is killed', async () => {
  const { result, status, spawns } = await probe('too-old', { version: '2023-01-01' })
  expect(result.ok).toBe(false)
  expect(result.error).toBe(
    'mcp: server "s" answered protocol "2023-01-01" (asked 2025-11-25); this client speaks 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05',
  )
  expect(spawns).toBe(1)
  // The child was killed; the probe then stopped nothing, because nothing was
  // running.
  expect(status.pid).toBeUndefined()
  expect(status.failures).toBe(1)
})

test('a missing protocolVersion is E_VERSION naming the field', async () => {
  const { result } = await probe('missing', { version: null })
  expect(result.ok).toBe(false)
  expect(result.error).toContain('answered initialize without a protocolVersion (asked 2025-11-25)')
})

test('a JSON-RPC error in reply to initialize is E_VERSION, quoting the server', async () => {
  const directory = join(root, 'error')
  const stub = writeStub(directory, {
    initError: { code: -32602, message: 'Invalid params' },
  })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    const [result] = await harness.supervisor.probe('s')
    expect(result?.ok).toBe(false)
    expect(result?.error).toContain(
      'mcp: server "s" refused initialize: Invalid params (JSON-RPC -32602); this client speaks',
    )
  } finally {
    await harness.dispose()
  }
})

test('a server answer is reported on the status the CLI prints', async () => {
  const directory = join(root, 'status')
  const stub = writeStub(directory, {
    tools: TOOLS,
    serverInfo: { name: 'named-server', version: '9.9.9' },
  })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    await harness.tools.list()
    const status = harness.supervisor.statuses()[0]
    expect(status?.protocolVersion).toBe('2025-11-25')
    expect(status?.serverInfo).toEqual({ name: 'named-server', version: '9.9.9' })
    // Listing asks for nothing: the policy is recorded, and never exercised by a
    // probe.
    expect(status?.approval).toBe('annotations')
    expect(status?.tools).toBe(1)
  } finally {
    await harness.dispose()
  }
})
