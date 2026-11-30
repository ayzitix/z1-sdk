/**
 * The environment a child actually receives (§A.4).
 *
 * The stub dumps its own `process.env`, so this is the real environment of a real
 * child: PATH and the allow-list ride along, `envAllow` copies names, `env` adds
 * values, and the host's secrets do not appear at all — including the ones set in
 * this test's own environment.
 */

import { join } from 'node:path'

import { afterAll, beforeAll, expect, test } from 'vitest'

import {
  configFor,
  harnessFor,
  removeDirectory,
  stubEnv,
  temporaryDirectory,
  writeStub,
} from './fixtures.ts'

let root: string
let previousRiver: string | undefined
let previousToken: string | undefined

beforeAll(async () => {
  root = await temporaryDirectory('env')
  // The test's own environment is the host environment a server must not inherit.
  previousRiver = process.env['RIVER_API_KEY']
  previousToken = process.env['Z1_GITHUB_TOKEN']
  process.env['RIVER_API_KEY'] = 'sk-river-must-not-travel'
  process.env['Z1_GITHUB_TOKEN'] = 'gh-must-not-travel'
})

afterAll(async () => {
  for (const [name, value] of [
    ['RIVER_API_KEY', previousRiver],
    ['Z1_GITHUB_TOKEN', previousToken],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  await removeDirectory(root)
})

const TOOLS = [{ name: 'env', inputSchema: { type: 'object', properties: {} } }]

/** Dump the child's environment through one call. */
async function childEnv(label: string, entry: Record<string, unknown>): Promise<Record<string, string>> {
  const directory = join(root, label)
  const stub = writeStub(directory, { tools: TOOLS, envDump: true })
  const config = configFor(directory, {
    s: {
      type: 'stdio',
      command: stub.command,
      args: stub.args,
      env: stubEnv(directory),
      ...entry,
    },
  })
  const harness = harnessFor(config)
  try {
    await harness.tools.list()
    const text = await harness.tools.call('mcp.s.env', {})
    return JSON.parse(String(text)) as Record<string, string>
  } finally {
    await harness.dispose()
  }
}

test('PATH, envAllow names and env values reach the child; the host secrets do not', async () => {
  const env = await childEnv('plain', {})

  expect(env['PATH']).toBeDefined()
  expect(env['Z1_MCP_STUB_LOG']).toBeDefined()
  // In the host environment, and absent from the child's.
  expect(process.env['RIVER_API_KEY']).toBe('sk-river-must-not-travel')
  expect(env['RIVER_API_KEY']).toBeUndefined()
  expect(env['Z1_GITHUB_TOKEN']).toBeUndefined()
  // No `Z1_*` of the host rides along either, only the one the config set.
  expect(Object.keys(env).filter((key) => key.startsWith('Z1_'))).toEqual(['Z1_MCP_STUB_LOG', 'Z1_MCP_STUB_SPEC_FILE'])
})

test('envAllow copies a name, and env adds a literal value', async () => {
  const env = await childEnv('allowed', {
    envAllow: ['RIVER_API_KEY'],
    env: { Z1_MCP_STUB_SPEC_FILE: join(root, 'allowed', 'stub-spec.json'), Z1_EXTRA_SETTING: 'kept' },
  })
  expect(env['RIVER_API_KEY']).toBe('sk-river-must-not-travel')
  expect(env['Z1_EXTRA_SETTING']).toBe('kept')
})

test('the Windows-only names appear on win32 and nowhere else', async () => {
  const env = await childEnv('platform', {})
  const hasSystemRoot = env['SystemRoot'] !== undefined
  expect(hasSystemRoot).toBe(process.platform === 'win32')
})
