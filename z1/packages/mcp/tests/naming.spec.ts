/**
 * The name the host composes (§C.1).
 *
 * A server's own tool name never reaches the model unchanged: it is sanitised,
 * capped, and prefixed with a segment the host owns. These are the four rules
 * that decide what a model can type, and the length cap is the one that has to
 * stay deterministic — the same raw name must produce the same 64 characters on
 * every run, or a transcript stops matching the inventory.
 */

import { createHash } from 'node:crypto'

import { describe, expect, test } from 'vitest'

import {
  PUBLIC_TOOL_NAME_PATTERN,
  foldDescription,
  normalizeAnnotations,
  normalizeInputSchema,
  publicToolName,
  safeToolSegment,
} from '../src/index.ts'

describe('safeToolSegment', () => {
  test('spaces become one underscore', () => {
    expect(safeToolSegment('read file')).toBe('read_file')
  })

  test('dots and slashes are replaced, then collapsed', () => {
    expect(safeToolSegment('a.b/c')).toBe('a_b_c')
    expect(safeToolSegment('a..b')).toBe('a_b')
  })

  test('leading and trailing underscores are stripped, and an empty name is "tool"', () => {
    expect(safeToolSegment('__read__')).toBe('read')
    expect(safeToolSegment('***')).toBe('tool')
    expect(safeToolSegment('')).toBe('tool')
  })

  test('a name of only allowed characters is unchanged, except for its case', () => {
    expect(safeToolSegment('read_text_file-2')).toBe('read_text_file-2')
    // The server's capitalisation is its own spelling, not part of the name: a
    // model must not have to reproduce it, and `Read_File` is the same tool as
    // `read_file` (§C.6).
    expect(safeToolSegment('Read_File')).toBe('read_file')
    expect(safeToolSegment('Read Me')).toBe('read_me')
  })
})

describe('publicToolName', () => {
  test('the server segment is the config key, never the server’s own name', () => {
    expect(publicToolName('gh-issues', 'list')).toBe('mcp.gh-issues.list')
  })

  test('a 90-character name becomes exactly 64 characters plus a stable hash', () => {
    const raw = 'z'.repeat(90)
    const name = publicToolName('s', raw)
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8)
    expect(name).toBe(`mcp.s.${'z'.repeat(49)}_${hash}`)
    expect(name).toHaveLength(64)
    expect(name.endsWith(`_${hash}`)).toBe(true)
    // Deterministic: the same input, the same name, on every call.
    expect(publicToolName('s', raw)).toBe(name)
  })

  test('a name that fits is untouched', () => {
    expect(publicToolName('fs', 'list_allowed_directories')).toBe('mcp.fs.list_allowed_directories')
  })

  test('every produced name matches the public pattern', () => {
    const raws = ['read file', 'a.b/c', 'z'.repeat(90), '***', 'Read_File', 'x'.repeat(200)]
    for (const server of ['fs', 'a', 'gh-issues', 'a'.repeat(32)]) {
      for (const raw of raws) {
        const name = publicToolName(server, raw)
        expect(name).toMatch(PUBLIC_TOOL_NAME_PATTERN)
        expect(name.length).toBeLessThanOrEqual(64)
      }
    }
  })
})

describe('normalizeInputSchema', () => {
  test('a schema that is not an object becomes the empty object schema', () => {
    expect(normalizeInputSchema(undefined)).toEqual({ type: 'object', properties: {} })
    expect(normalizeInputSchema(null)).toEqual({ type: 'object', properties: {} })
    expect(normalizeInputSchema('nope')).toEqual({ type: 'object', properties: {} })
  })

  test('the top-level $schema is dropped, nested keys survive', () => {
    const schema = normalizeInputSchema({
      type: 'object',
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: { path: { type: 'string' } },
      required: ['path'],
      $defs: { point: { type: 'object' } },
    })
    expect(schema).not.toHaveProperty('$schema')
    expect(schema['type']).toBe('object')
    expect(schema['required']).toEqual(['path'])
    expect(schema['$defs']).toEqual({ point: { type: 'object' } })
  })

  test('a non-object type is forced, and non-object properties are replaced', () => {
    expect(normalizeInputSchema({ type: 'array', properties: [] })).toEqual({
      type: 'object',
      properties: {},
    })
  })
})

describe('foldDescription', () => {
  test('a title is folded in with an em dash, and never left blank', () => {
    expect(
      foldDescription({ server: 'fs', raw: 'read', title: 'Read File', description: 'Reads it.' }),
    ).toBe('Read File — Reads it.')
    expect(foldDescription({ server: 'fs', raw: 'read', title: 'Read File', description: undefined })).toBe(
      'Read File',
    )
    expect(foldDescription({ server: 'fs', raw: 'read', title: undefined, description: 'Reads it.' })).toBe(
      'Reads it.',
    )
    expect(
      foldDescription({ server: 'fs', raw: 'read', title: undefined, description: undefined }),
    ).toBe('MCP tool "read" on server "fs"')
  })

  test('a multi-line title is flattened, because the row is one line', () => {
    expect(
      foldDescription({ server: 'fs', raw: 'read', title: 'A\nB', description: undefined }),
    ).toBe('A B')
  })
})

describe('normalizeAnnotations', () => {
  test('only the four boolean hints survive, and nothing is invented', () => {
    expect(
      normalizeAnnotations({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        title: 'ignored',
      }),
    ).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    })
    expect(normalizeAnnotations(undefined)).toEqual({})
    expect(normalizeAnnotations({ readOnlyHint: 'true' })).toEqual({})
  })
})
