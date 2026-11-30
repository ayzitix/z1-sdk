/**
 * One stdout line over the frame cap kills the connection (§B.6).
 *
 * Memory is the asset here, not the sequence number: the framer drops the bytes
 * as soon as the cap is passed and keeps only a counter, so the message can name
 * the real size of a line the process never held.
 */

import { join } from 'node:path'

import { afterAll, beforeAll, expect, test } from 'vitest'

import { LineFramer, MAX_FRAME_BYTES } from '../src/index.ts'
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
  root = await temporaryDirectory('frame')
})

afterAll(async () => {
  await removeDirectory(root)
})

test('a 9 MiB line is refused with both byte counts, and the child is killed', async () => {
  const directory = join(root, 'a')
  const nineMiB = 9 * 1024 * 1024
  const stub = writeStub(directory, { bigLine: nineMiB })
  const config = configFor(directory, {
    s: {
      type: 'stdio',
      command: stub.command,
      args: stub.args,
      env: stubEnv(directory),
      timeouts: { startMs: 5_000 },
    },
  })
  const harness = harnessFor(config)
  try {
    const [result] = await harness.supervisor.probe('s')
    expect(result?.ok).toBe(false)
    expect(result?.error).toBe(
      'mcp: server "s" wrote a 9437184-byte line, over the 8388608-byte frame limit; killed it',
    )
    expect(harness.supervisor.statuses()[0]?.pid).toBeUndefined()
  } finally {
    await harness.dispose()
  }
})

test('the framer holds nothing of an oversized line', () => {
  const lines: string[] = []
  let report: { bytes: number } | undefined
  const framer = new LineFramer({
    line: (text) => lines.push(text),
    overflow: (bytes) => {
      report = { bytes }
    },
  })

  // 9 MiB of text, then the newline that ends the line.
  const chunk = 'z'.repeat(1024 * 1024)
  for (let index = 0; index < 9; index += 1) framer.write(chunk)
  // Nothing is delivered while the line is open, and the buffer never grew past
  // the cap: what is retained is the cap, not the line.
  expect(lines).toEqual([])
  expect(report).toBeUndefined()

  framer.write('\n')
  expect(report).toEqual({ bytes: 9 * 1024 * 1024 })
  expect(lines).toEqual([])
  expect(framer.dead).toBe(true)
  expect(MAX_FRAME_BYTES).toBe(8 * 1024 * 1024)

  // After the overflow the framer delivers nothing more.
  framer.write('{"jsonrpc":"2.0","id":9,"result":{}}\n')
  expect(lines).toEqual([])
})

test('a line exactly at the cap is delivered, and a \\r is stripped', () => {
  const lines: string[] = []
  const framer = new LineFramer({ line: (text) => lines.push(text), overflow: () => undefined })
  const payload = 'a'.repeat(MAX_FRAME_BYTES - 1)
  framer.write(`${payload}\r\n`)
  expect(lines).toHaveLength(1)
  expect(lines[0]).toHaveLength(MAX_FRAME_BYTES - 1)
  expect(lines[0]?.endsWith('a')).toBe(true)
})
