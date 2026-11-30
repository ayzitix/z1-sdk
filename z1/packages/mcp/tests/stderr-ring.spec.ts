/**
 * The bounded stderr ring (§D.5).
 *
 * The tail is kept, `dropped` counts what fell off the front, a chunk that is not
 * text becomes a marker instead of replacement-character soup, and a lone low
 * surrogate at the cut point is trimmed. A server that writes everything to
 * stderr is a failing server, and its last lines are what name the cause.
 */

import { expect, test } from 'vitest'

import { STDERR_RETAIN_CHARS, StderrRing } from '../src/index.ts'

test('200 KiB of stderr keeps the last 65536 characters and counts the rest', () => {
  const ring = new StderrRing()
  const line = `${'x'.repeat(99)}\n`
  let written = 0
  while (written < 200 * 1024) {
    ring.write(Buffer.from(line, 'utf8'))
    written += line.length
  }
  ring.write(Buffer.from('the last line\n', 'utf8'))

  expect(ring.text).toHaveLength(STDERR_RETAIN_CHARS)
  expect(ring.text.endsWith('the last line\n')).toBe(true)
  expect(ring.dropped).toBe(written + 'the last line\n'.length - STDERR_RETAIN_CHARS)
  expect(ring.text.length + ring.dropped).toBe(written + 'the last line\n'.length)
})

test('a NUL-bearing chunk becomes a marker, never replacement characters', () => {
  const ring = new StderrRing(1_024)
  ring.write(Buffer.from('before\n', 'utf8'))
  ring.write(Buffer.from([0x00, 0x01, 0x02, 0x03]))
  expect(ring.text).toContain('<binary 4 bytes>')
  expect(ring.text).not.toContain('\uFFFD')
})

test('a multi-byte character split across two chunks survives', () => {
  const ring = new StderrRing(1_024)
  const bytes = Buffer.from('héllo\n', 'utf8')
  ring.write(bytes.subarray(0, 2))
  ring.write(bytes.subarray(2))
  expect(ring.text).toBe('héllo\n')
})

test('the retained tail never starts with half a surrogate pair', () => {
  // Whatever the limit, the first kept unit is never a lone low surrogate: the
  // pair is dropped whole rather than shown as an unprintable half.
  const pair = String.fromCodePoint(0x1f600)
  for (const limit of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const ring = new StderrRing(limit)
    ring.write(Buffer.from('aaaa' + pair + 'bbbb', 'utf8'))
    const first = ring.text.charCodeAt(0)
    expect(first >= 0xdc00 && first <= 0xdfff).toBe(false)
    expect(ring.text.length + ring.dropped).toBe(10)
  }
})

test('tail() quotes at most three non-empty lines and 400 characters, from the end', () => {
  const ring = new StderrRing(4_096)
  ring.write(Buffer.from('one\ntwo\n\nthree\nfour\n', 'utf8'))
  // One line: the newline between two quoted lines is escaped, so a server
  // cannot begin a line of its own inside the message that quotes it.
  expect(ring.tail()).toBe('two\\u{000A}three\\u{000A}four')
  expect(ring.tail()).not.toContain('\n')
  expect(ring.tail(1)).toBe('four')

  const long = new StderrRing(4_096)
  long.write(Buffer.from(`${'y'.repeat(500)}\nboom\n`, 'utf8'))
  expect(long.tail(3, 400)).toHaveLength(400)
  expect(long.tail(3, 400).endsWith('boom')).toBe(true)
})

test('end() flushes a complete character that was split across writes', () => {
  const ring = new StderrRing(64)
  expect(ring.empty).toBe(true)
  const bytes = Buffer.from('torn e', 'utf8')
  ring.write(bytes.subarray(0, bytes.length - 1))
  ring.write(bytes.subarray(bytes.length - 1))
  ring.end()
  expect(ring.text).toBe('torn e')
  expect(ring.empty).toBe(false)
})
