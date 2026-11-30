/**
 * Three raw names that collapse into one public name (§C.6.1).
 *
 * The first in `tools/list` order wins; the other two are recorded with the
 * winner named, printed by `status`, and refused with a message that quotes both
 * raw names — because the model only ever saw the winner, and a person needs to
 * know why a name they can read in the server's own source is missing.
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
  root = await temporaryDirectory('collision')
})

afterAll(async () => {
  await removeDirectory(root)
})

function toolsOf(...names: readonly string[]): unknown[] {
  return names.map((name) => ({
    name,
    title: `Tool ${name}`,
    description: 'A tool.',
    inputSchema: { type: 'object', properties: {} },
  }))
}

test('one name is registered, two are skipped, and the winner answers', async () => {
  const directory = join(root, 'a')
  const stub = writeStub(directory, {
    tools: toolsOf('read_file', 'read file', 'Read_File'),
  })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    const catalog = (await harness.tools.list()).filter((schema) => schema.name.startsWith('mcp.s.'))
    expect(catalog.map((schema) => schema.name)).toEqual(['mcp.s.read_file'])

    const status = harness.supervisor.statuses()[0]
    expect(status?.tools).toBe(1)
    expect(status?.skipped.map((entry) => entry.raw)).toEqual(['read file', 'Read_File'])
    expect(status?.skipped[0]?.publicName).toBe('mcp.s.read_file')
    expect(status?.skipped[0]?.reason).toBe('name collision with "read_file"')
    expect(status?.skipped[0]?.winner).toBe('read_file')

    // The winner's handler is the one that ran: the stub echoes the raw name it
    // was asked for, so a call reaching either loser would show up here.
    expect(await harness.tools.call('mcp.s.read_file', {})).toBe('ok read_file')
  } finally {
    await harness.dispose()
  }
})

test('a call to a name an MCP tool shadows is refused, not silently re-routed', async () => {
  const directory = join(root, 'b')
  const stub = writeStub(directory, {
    tools: toolsOf('read_file', 'read file'),
    callResults: {
      read_file: { content: [{ type: 'text', text: 'not reached' }] },
    },
  })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    await harness.tools.list()
    expect(await harness.tools.call('mcp.s.read_file', {})).toBe('not reached')
    // `mcp.s.read_file` is the only name; there is no second name for the loser.
    let message = ''
    try {
      await harness.tools.call('mcp.s.read-file', {})
    } catch (error) {
      message = textOf(error)
    }
    expect(message).toContain('unknown tool "mcp.s.read-file" on server "s"')
  } finally {
    await harness.dispose()
  }
})

test('a name that only exists as skipped answers E_NOT_REGISTERED, with the reason', async () => {
  const directory = join(root, 'c')
  // A schema over the 32 KiB budget is dropped, and its name is then a name the
  // catalog knows about but cannot answer: a different refusal from "unknown".
  const huge: Record<string, string> = {}
  for (let index = 0; index < 400; index += 1) {
    huge[`field_${String(index)}`] = 'y'.repeat(100)
  }
  const stub = writeStub(directory, {
    tools: [
      { name: 'huge', inputSchema: { type: 'object', properties: huge } },
      { name: 'small', inputSchema: { type: 'object', properties: {} } },
    ],
  })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    const names = (await harness.tools.list()).map((schema) => schema.name)
    expect(names).toContain('mcp.s.small')
    expect(names).not.toContain('mcp.s.huge')

    const skipped = harness.supervisor.statuses()[0]?.skipped ?? []
    expect(skipped).toHaveLength(1)
    expect(skipped[0]?.publicName).toBe('mcp.s.huge')
    expect(skipped[0]?.reason).toMatch(/^schema is \d+ bytes \(limit 32768\)$/)

    await expect(harness.tools.call('mcp.s.huge', {})).rejects.toThrow(
      /mcp\.s\.huge is not registered on server "s": schema is \d+ bytes \(limit 32768\)/,
    )
  } finally {
    await harness.dispose()
  }
})
