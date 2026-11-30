/**
 * What a `tools/call` result becomes (§C.4).
 *
 * The common case stays plain text; a server that answers only structured data
 * is read as JSON; an image or a blob goes to the artifact store and the tool
 * result carries `{ kind, mimeType, artifact, bytes }`; text is capped head+tail
 * around a marker; and `isError: true` becomes a thrown `E_TOOL` whose message is
 * the server's own text.
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { afterAll, beforeAll, expect, test } from 'vitest'

import type { Json } from '@z1/node'

import { MAX_RESULT_TEXT_CHARS } from '../src/index.ts'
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
  root = await temporaryDirectory('result')
})

afterAll(async () => {
  await removeDirectory(root)
})

/** A 3-byte "PNG": the mapping only cares about bytes and the MIME type. */
const IMAGE_BYTES = Buffer.from([0x89, 0x50, 0x4e])
const IMAGE_BASE64 = IMAGE_BYTES.toString('base64')

const BIG = `${'h'.repeat(MAX_RESULT_TEXT_CHARS)}${'t'.repeat(MAX_RESULT_TEXT_CHARS)}`

const RESULT: Record<string, unknown> = {
  text_only: { content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] },
  text_image: {
    content: [
      { type: 'text', text: '[FILE] hello.png' },
      { type: 'image', data: IMAGE_BASE64, mimeType: 'image/png' },
    ],
  },
  resource_text: {
    content: [
      { type: 'resource', resource: { uri: 'file:///notes.md', mimeType: 'text/markdown', text: '# Notes' } },
    ],
  },
  resource_blob: {
    content: [
      {
        type: 'resource',
        resource: { uri: 'file:///report.pdf', mimeType: 'application/pdf', blob: IMAGE_BASE64 },
      },
    ],
  },
  structured: { structuredContent: { files: ['a.txt'], count: 1 } },
  empty: { content: [] },
  big: { content: [{ type: 'text', text: BIG }] },
  failing: { isError: true, content: [{ type: 'text', text: 'ENOENT: no such file or directory' }] },
  unknown_block: { content: [{ type: 'video', data: IMAGE_BASE64 }] },
}

const TOOLS = Object.keys(RESULT).map((name) => ({ name, inputSchema: { type: 'object', properties: {} } }))

async function call(name: string): Promise<{ value: Json; error?: string }> {
  const directory = join(root, 'one')
  const stub = writeStub(directory, { tools: TOOLS, callResults: RESULT })
  const config = configFor(directory, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(directory) },
  })
  const harness = harnessFor(config)
  try {
    await harness.tools.list()
    try {
      return { value: await harness.tools.call(`mcp.s.${name}`, {}) }
    } catch (error) {
      return { value: null, error: textOf(error) }
    }
  } finally {
    await harness.dispose()
  }
}

test('text blocks are joined into one string', async () => {
  expect(await call('text_only')).toEqual({ value: 'hello\nworld' })
})

test('a text and an image become an object, and the image is an artifact by hash', async () => {
  const { value } = await call('text_image')
  const record = value as Record<string, Json>
  expect(record['text']).toBe('[FILE] hello.png')
  const first = (record['attachments'] as Json[])[0] as Record<string, Json>
  expect(first['kind']).toBe('image')
  expect(first['mimeType']).toBe('image/png')
  expect(first['bytes']).toBe(IMAGE_BYTES.byteLength)
  expect(first['artifact']).toBe(createHash('sha256').update(IMAGE_BYTES).digest('hex'))
})

test('a short resource text is inlined, and a blob becomes an artifact', async () => {
  const inline = (await call('resource_text')).value as Record<string, Json>
  const resource = (inline['attachments'] as Json[])[0] as Record<string, Json>
  expect(resource).toMatchObject({ kind: 'resource', uri: 'file:///notes.md', text: '# Notes' })

  const blob = (await call('resource_blob')).value as Record<string, Json>
  const stored = (blob['attachments'] as Json[])[0] as Record<string, Json>
  expect(stored['kind']).toBe('resource')
  expect(stored['bytes']).toBe(IMAGE_BYTES.byteLength)
  expect(typeof stored['artifact']).toBe('string')
  expect(stored['text']).toBeUndefined()
})

test('structuredContent alone is read as compact JSON', async () => {
  expect((await call('structured')).value).toBe('{"files":["a.txt"],"count":1}')
})

test('empty content is an empty string, not an object', async () => {
  expect((await call('empty')).value).toBe('')
})

test('over-long text keeps head and tail around the marker', async () => {
  const { value } = await call('big')
  const text = value as string
  expect(text.startsWith('h'.repeat(100))).toBe(true)
  expect(text.endsWith('t'.repeat(100))).toBe(true)
  expect(text).toContain(
    `… [mcp: ${String(MAX_RESULT_TEXT_CHARS)} of ${String(BIG.length)} characters] …`,
  )
  expect(text.length).toBe(MAX_RESULT_TEXT_CHARS + `\n… [mcp: ${String(MAX_RESULT_TEXT_CHARS)} of ${String(BIG.length)} characters] …\n`.length)
})

test('isError is thrown as E_TOOL with the server’s own text', async () => {
  const { error } = await call('failing')
  expect(error).toBe('mcp.s.failing failed: ENOENT: no such file or directory')
})

test('a block with no mapping is kept as an unknown row, not dropped', async () => {
  const { value } = await call('unknown_block')
  const record = value as Record<string, Json>
  expect((record['attachments'] as Json[])[0]).toMatchObject({ kind: 'unknown', type: 'video' })
})
