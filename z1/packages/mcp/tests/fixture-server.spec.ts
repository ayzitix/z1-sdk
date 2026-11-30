/**
 * The real `@modelcontextprotocol/server-filesystem` against the real fixture.
 *
 * This is the one case in this package that talks to a server nobody here wrote:
 * the transcript in `z2q-fixtures/handshake-legacy.log` says it answers
 * `2025-11-25`, calls itself `secure-filesystem-server` 2.4.1, and lists ten
 * read-only tools. Everything else in the suite is a stub this package also
 * wrote, so a stub and the client could agree on a mistake.
 *
 * It skips, with a reason, when the fixture is not on this machine.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { Json } from '@z1/node'

import type { ApprovalRequest } from '@z1/node'

import { createMcpServers, loadMcpConfig } from '../src/index.ts'
import {
  FIXTURE_PRESENT,
  FIXTURE_ROOT,
  FIXTURE_SERVER,
  FIXTURE_SKIP_REASON,
  alive,
  removeDirectory,
  temporaryDirectory,
  waitFor,
} from './fixtures.ts'

/** A one-pixel PNG: enough for `read_media_file` to answer with real bytes. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let root: string
let media: string

beforeAll(async () => {
  root = await temporaryDirectory('fixture')
  media = join(root, 'media')
  mkdirSync(media, { recursive: true })
  writeFileSync(join(media, 'pixel.png'), PNG)
})

afterAll(async () => {
  await removeDirectory(root)
})

/** A supervisor over the real server, with both allowed directories. */
function harness() {
  const file = join(root, 'mcp.json')
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      servers: {
        fs: {
          type: 'stdio',
          command: process.execPath,
          args: [FIXTURE_SERVER, FIXTURE_ROOT, media, '--read-only'],
          timeouts: { startMs: 20_000, listMs: 20_000, callMs: 20_000 },
        },
      },
    }),
    'utf8',
  )
  const config = loadMcpConfig({ workspace: root, env: { Z1_MCP_FILE: file } })
  const requests: ApprovalRequest[] = []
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
    approval: {
      async request(request) {
        requests.push(request)
        return 'allowed-once' as const
      },
    },
    artifacts: {
      async put(data) {
        return `sha-${String(data.byteLength)}`
      },
      async get() {
        return new Uint8Array()
      },
    },
  })
  return { supervisor, tools, requests }
}

/**
 * The suite runs when the fixture is present, and is skipped with the reason in
 * its name when it is not: a skipped test that says nothing is a test nobody
 * knows to re-enable.
 */
const fixtureSuite = FIXTURE_PRESENT
  ? (body: () => void): void => describe('the real filesystem server', body)
  : (body: () => void): void =>
      describe.skip(`the real filesystem server — ${FIXTURE_SKIP_REASON}`, body)

fixtureSuite(() => {
  test('negotiates 2025-11-25 and lists ten mcp.fs tools with no approval prompt', async () => {
    const { supervisor, tools, requests } = harness()
    try {
      const inventory = await tools.list()
      const names = inventory.map((schema) => schema.name).sort()
      expect(names).toEqual([
        'mcp.fs.directory_tree',
        'mcp.fs.get_file_info',
        'mcp.fs.list_allowed_directories',
        'mcp.fs.list_directory',
        'mcp.fs.list_directory_with_sizes',
        'mcp.fs.read_file',
        'mcp.fs.read_media_file',
        'mcp.fs.read_multiple_files',
        'mcp.fs.read_text_file',
        'mcp.fs.search_files',
      ])

      const status = supervisor.statuses()[0]
      expect(status?.protocolVersion).toBe('2025-11-25')
      expect(status?.serverInfo?.name).toBe('secure-filesystem-server')
      expect(status?.serverInfo?.version).toBe('2.4.1')
      expect(status?.state).toBe('ready')
      // Ten tools, all `readOnlyHint: true`, so nothing is asked.
      expect(status?.readOnlyTools).toBe(10)
      expect(requests).toEqual([])
    } finally {
      await supervisor.dispose()
    }
  })

  test('list_directory answers as plain text, not an object', async () => {
    const { tools, supervisor } = harness()
    try {
      await tools.list()
      const value = await tools.call('mcp.fs.list_directory', { path: FIXTURE_ROOT })
      expect(value).toBe('[FILE] hello.txt\n[FILE] notes.md\n[DIR] subdir')
    } finally {
      await supervisor.dispose()
    }
  })

  test('read_text_file returns the file body, and no approval was requested', async () => {
    const { tools, requests, supervisor } = harness()
    try {
      await tools.list()
      const value = await tools.call('mcp.fs.read_text_file', {
        path: `${FIXTURE_ROOT}/notes.md`,
      })
      expect(typeof value).toBe('string')
      expect((value as string).length).toBeGreaterThan(0)
      expect(requests).toEqual([])
    } finally {
      await supervisor.dispose()
    }
  })

  test('list_allowed_directories reports the fixture root', async () => {
    const { tools, supervisor } = harness()
    try {
      await tools.list()
      const value = await tools.call('mcp.fs.list_allowed_directories', {})
      expect(String(value)).toContain('fs-root')
    } finally {
      await supervisor.dispose()
    }
  })

  test('read_media_file puts a PNG in the artifact store and returns an image block', async () => {
    const { tools, supervisor } = harness()
    try {
      await tools.list()
      const value = await tools.call('mcp.fs.read_media_file', {
        path: join(media, 'pixel.png'),
      }) as Record<string, Json>
      expect(typeof value).toBe('object')
      const attachments = value['attachments'] as Json[]
      const first = attachments[0] as Record<string, Json>
      expect(first['kind']).toBe('image')
      expect(first['mimeType']).toBe('image/png')
      expect(first['artifact']).toBe(`sha-${String(PNG.byteLength)}`)
      expect(first['bytes']).toBe(PNG.byteLength)
    } finally {
      await supervisor.dispose()
    }
  })

  test('dispose leaves no live child', async () => {
    const { tools, supervisor } = harness()
    await tools.list()
    const pid = supervisor.statuses()[0]?.pid
    expect(pid).toBeDefined()
    await supervisor.dispose()
    await waitFor(() => !alive(pid), 'the child to exit', 3_000)
    expect(alive(pid)).toBe(false)
    expect(supervisor.statuses()[0]?.state).toBe('stopped')
  })
})
