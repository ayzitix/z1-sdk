/**
 * `readMcpDocument`: the validator `z1 mcp add` writes with (§F.2).
 *
 * `@z1/hooks` exports `readHooksDocument` so `z1 hooks add` can validate a
 * document before writing it; this is the same shape for `mcp.json`, and it is
 * the same rules: the reader calls the loader's own parser, so a document it
 * accepts is a document `createRuntime` accepts. The case that matters is the
 * refusal: a bad value must never land in a file the user then has to debug from
 * a runtime that refuses to start.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { McpConfigError, loadMcpConfig, readMcpDocument } from '../src/index.ts'
import { removeDirectory, temporaryDirectory, textOf } from './fixtures.ts'

const GOOD = {
  schemaVersion: 1,
  servers: {
    fs: { type: 'stdio', command: 'node', args: ['server.js'], env: { LOG: 'warn' } },
    docs: {
      type: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer ${env:DOCS_TOKEN}' },
      timeouts: { callMs: 30_000 },
    },
  },
}

test('a valid document returns the servers the loader would hand out, sorted and resolved', async () => {
  const workspace = await temporaryDirectory('document-good')
  try {
    const path = join(workspace, 'mcp.json')
    const document = readMcpDocument({ path, text: JSON.stringify(GOOD, null, 2) })

    expect([...document.servers.keys()]).toEqual(['docs', 'fs'])
    expect(document.path).toBe(path)
    expect(document.warnings).toEqual([])

    const docs = document.servers.get('docs')
    expect(docs?.type).toBe('http')
    expect(docs?.url).toBe('https://mcp.example.com/mcp')
    expect(docs?.timeouts.callMs).toBe(30_000)
    // Defaults are resolved here too, not left for a later reader to invent.
    expect(docs?.timeouts.startMs).toBe(10_000)
    expect(docs?.approval).toBe('annotations')

    const fs = document.servers.get('fs')
    expect(fs?.command).toBe('node')
    expect(fs?.args).toEqual(['server.js'])
    expect(fs?.env).toEqual({ LOG: 'warn' })
    // A relative `cwd` resolves against the document's own directory.
    expect(fs?.cwd).toBe(workspace)
  } finally {
    await removeDirectory(workspace)
  }
})

test('a bad document is refused with the loader line, and the file is untouched', async () => {
  const workspace = await temporaryDirectory('document-bad')
  try {
    const path = join(workspace, 'mcp.json')
    const onDisk = `${JSON.stringify(GOOD, null, 2)}\n`
    writeFileSync(path, onDisk, 'utf8')

    // The command a `z1 mcp add` would write: the url is not absolute.
    const broken = {
      ...GOOD,
      servers: { ...GOOD.servers, docs: { type: 'http', url: 'mcp.example.com/mcp' } },
    }
    const error = (() => {
      try {
        readMcpDocument({ path, text: JSON.stringify(broken) })
        return undefined
      } catch (thrown: unknown) {
        return thrown
      }
    })()

    expect(error).toBeInstanceOf(McpConfigError)
    expect(textOf(error)).toBe(
      `mcp: "${path}": server "docs".url must be an absolute http or https URL`,
    )
    // Validating is not writing: the bytes on disk are exactly the ones that
    // were there before the refusal.
    expect(readFileSync(path, 'utf8')).toBe(onDisk)
  } finally {
    await removeDirectory(workspace)
  }
})

test('the reader and the loader refuse the same text with the same message', async () => {
  const workspace = await temporaryDirectory('document-same')
  try {
    const path = join(workspace, 'mcp.json')
    const broken = [
      { schemaVersion: 2, servers: {} },
      { schemaVersion: 1, servers: { 'Bad Name': { type: 'stdio', command: 'node' } } },
      { schemaVersion: 1, servers: { fs: { type: 'sse', url: 'https://x/mcp' } } },
      { schemaVersion: 1, servers: { fs: { type: 'stdio' } } },
      { schemaVersion: 1, servers: { docs: { type: 'http', url: 'ftp://x/mcp' } } },
      { schemaVersion: 1, servers: { docs: { type: 'http', url: 'https://x/mcp', headers: { Accept: 'x' } } } },
      { schemaVersion: 1, servers: { fs: { type: 'stdio', command: 'node', timeouts: { callMs: 300_000 } } } },
      { schemaVersion: 1, servers: {}, extra: true },
      '{ not json',
    ]
    for (const text of broken) {
      writeFileSync(path, typeof text === 'string' ? text : JSON.stringify(text), 'utf8')
      const fromLoader = messageOfThrow(() => loadMcpConfig({ workspace, file: path }))
      const fromReader = messageOfThrow(() => readMcpDocument({ path }))
      expect(fromReader).toBe(fromLoader)
      expect(fromReader.startsWith('mcp: ')).toBe(true)
    }
  } finally {
    await removeDirectory(workspace)
  }
})

test('a path that does not exist yet is an empty document with one note, so add can create it', async () => {
  const workspace = await temporaryDirectory('document-missing')
  try {
    const path = join(workspace, 'nested', 'mcp.json')
    const document = readMcpDocument({ path })
    expect(document.servers.size).toBe(0)
    expect(document.warnings).toEqual([`mcp: "${path}" does not exist yet`])
  } finally {
    await removeDirectory(workspace)
  }
})

test('an http url carrying a fragment is refused at load', async () => {
  const workspace = await temporaryDirectory('document-fragment')
  try {
    const path = join(workspace, 'mcp.json')
    const body = {
      schemaVersion: 1,
      servers: { docs: { type: 'http', url: 'https://mcp.example.com/mcp#token=abc' } },
    }
    writeFileSync(path, JSON.stringify(body), 'utf8')
    const message = messageOfThrow(() => readMcpDocument({ path }))
    expect(message).toBe(
      `mcp: "${path}": server "docs".url must not carry a fragment; everything from "#" onwards ` +
        `is never sent to the server`,
    )
    // The same refusal reaches a run, not just the CLI: a URL that cannot work
    // is a file to fix, never a server that failed.
    expect(messageOfThrow(() => loadMcpConfig({ workspace, file: path }))).toBe(message)
  } finally {
    await removeDirectory(workspace)
  }
})

/** The message of the error a call throws, or a marker when it threw nothing. */
function messageOfThrow(run: () => unknown): string {
  try {
    run()
    return '<it did not throw>'
  } catch (error: unknown) {
    return textOf(error)
  }
}
