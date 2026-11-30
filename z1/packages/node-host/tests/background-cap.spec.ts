/**
 * The output window: capped, compacted to the newest 4 MiB, and cut on
 * character boundaries.
 *
 * The numbers here are the shipped ones — 8 MiB on disk, 4 MiB kept — because a
 * test with toy constants would not prove the invariant a person relies on: a
 * read at any cursor either returns bytes or says exactly how many were
 * dropped, and `droppedBytes + stat(out.log).size === size` at every instant.
 */

import { readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, expect, test, vi } from 'vitest'

// Every case here spawns real processes; on a loaded Windows box the 5 s
// default turns an honest pass into a flake.
vi.setConfig({ testTimeout: 30_000 })

import {
  BackgroundTasks,
  KEEP_LOG_BYTES,
  MAX_LOG_BYTES,
  backgroundLogBytes,
  readBackgroundTaskRecord,
} from '../src/index.ts'
import { removeDir, tempDir, waitFor } from './background-fixture.ts'

interface Harness {
  tasks: BackgroundTasks
  dir: string
  work: string
}

const open: Harness[] = []

function harness(maxLogBytes?: number, keepLogBytes?: number): Harness {
  const dir = tempDir()
  const work = tempDir('z1-bg-work-')
  const tasks = new BackgroundTasks({
    dir,
    ...(maxLogBytes === undefined ? {} : { maxLogBytes }),
    ...(keepLogBytes === undefined ? {} : { keepLogBytes }),
  })
  open.push({ tasks, dir, work })
  return { tasks, dir, work }
}

afterEach(async () => {
  for (const item of open.splice(0)) {
    await item.tasks.dispose()
    removeDir(item.dir)
    removeDir(item.work)
  }
})

test('16 MiB of output is capped at 8 MiB on disk and compacted to the newest 4 MiB', async () => {
  const { tasks, work, dir } = harness()
  const script = "const a = Buffer.alloc(16*1024*1024, 0x41); process.stdout.write(a); process.stdout.write('END-MARKER\\n')"
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', script],
    cwd: work,
  })
  await waitFor(
    () => tasks.read({ id: started.id }).endedAt !== null,
    60_000,
    'the 16 MiB task to finish',
  )
  const done = tasks.read({ id: started.id })

  // The stream is 16 MiB of text; the file is bounded; the arithmetic closes.
  const logBytes = backgroundLogBytes(dir, started.id)
  expect(done.size).toBe(16 * 1024 * 1024 + Buffer.byteLength('END-MARKER\n'))
  expect(done.droppedBytes + logBytes).toBe(done.size)
  expect(logBytes).toBeGreaterThanOrEqual(KEEP_LOG_BYTES)
  expect(logBytes).toBeLessThanOrEqual(MAX_LOG_BYTES)
  expect(done.capped).toBe(true)

  // A read at 0 is a success that names the total dropped.
  const truncated = tasks.read({ id: started.id, cursor: 0, limit: 64 })
  expect(truncated.truncated).toBe(true)
  expect(truncated.droppedBytes).toBe(done.droppedBytes)
  expect(truncated.cursor).toBe(done.droppedBytes + 64)
  expect(truncated.output).toBe('A'.repeat(64))
  expect(truncated.output.includes('\uFFFD')).toBe(false)

  // A read at the retained head is the tail of what the task printed, and its
  // end is the marker the task wrote last.
  const head = tasks.read({ id: started.id, cursor: done.droppedBytes, limit: 64 })
  expect(head.truncated).toBe(false)
  expect(head.output).toBe('A'.repeat(64))
  const tail = tasks.read({ id: started.id, cursor: done.size - 11, limit: 64 })
  expect(tail.output).toBe('END-MARKER\n')
  expect(tail.more).toBe(false)

  // `out.log` is valid UTF-8 by construction.
  const text = readFileSync(join(dir, started.id, 'out.log'), 'utf8')
  expect(text.includes('\uFFFD')).toBe(false)
  expect(text.endsWith('END-MARKER\n')).toBe(true)
}, 120_000)

test('a task that prints a NUL byte gets a marker, real exit status and a valid log', async () => {
  const { tasks, work, dir } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: [
      '-e',
      "process.stdout.write(Buffer.from([0x41, 0x00, 0x42])); process.stdout.write('after\\n'); process.exit(7)",
    ],
    cwd: work,
  })
  await waitFor(() => tasks.read({ id: started.id }).endedAt !== null, 15_000, 'the task to finish')
  const done = tasks.read({ id: started.id })

  expect(done.status).toBe('exited')
  // The real exit status survives the binary chunk: it is never a kill.
  expect(done.exitCode).toBe(7)
  expect(done.output).toMatch(/<binary [0-9]+ bytes>/)
  expect(done.output).toContain('after')
  const log = readFileSync(join(dir, started.id, 'out.log'), 'utf8')
  expect(log.includes('A\u0000B')).toBe(false)
  expect(log.includes('\uFFFD')).toBe(false)
  const record = readBackgroundTaskRecord(join(dir, started.id))
  expect(record?.binaryChunks).toBeGreaterThanOrEqual(1)
})

test('invalid UTF-8 becomes a marker instead of replacement characters', async () => {
  const { tasks, work, dir } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: [
      '-e',
      "process.stdout.write(Buffer.from([0xff, 0xfe, 0xfd, 0xfc, 0xfb])); process.stdout.write('ok\\n')",
    ],
    cwd: work,
  })
  await waitFor(() => tasks.read({ id: started.id }).endedAt !== null, 15_000, 'the task to finish')
  const done = tasks.read({ id: started.id })
  expect(done.output).toContain('<binary 5 bytes>')
  const log = readFileSync(join(dir, started.id, 'out.log'), 'utf8')
  expect(log.includes('\uFFFD')).toBe(false)
  expect(done.exitCode).toBe(0)
})

test('a limit that lands inside a 4-byte character stops before it, and the next read returns it whole', async () => {
  const { tasks, work } = harness()
  // 62 ASCII bytes, then a 4-byte emoji, then more text: a 64-byte limit lands
  // two bytes inside the emoji.
  const script =
    "process.stdout.write('a'.repeat(62)); process.stdout.write('\\u{1F600}'); process.stdout.write('b'.repeat(100))"
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', script],
    cwd: work,
  })
  await waitFor(() => tasks.read({ id: started.id }).endedAt !== null, 15_000, 'the task to finish')
  const whole = tasks.read({ id: started.id }).output
  expect(whole).toBe(`${'a'.repeat(62)}\u{1F600}${'b'.repeat(100)}`)

  const first = tasks.read({ id: started.id, limit: 64 })
  // The window never advances over a byte the caller has not seen: the partial
  // character is trimmed off, and the cursor stops before it.
  expect(first.output).toBe('a'.repeat(62))
  expect(first.cursor).toBe(62)
  expect(first.output.includes('\uFFFD')).toBe(false)

  const second = tasks.read({ id: started.id, cursor: first.cursor, limit: 64 })
  // The next read decodes the character from its first byte, whole.
  expect(second.output).toBe(`\u{1F600}${'b'.repeat(60)}`)
  expect(Buffer.byteLength(second.output)).toBe(64)
  expect(second.output.includes('\uFFFD')).toBe(false)

  const rest = tasks.read({ id: started.id, cursor: second.cursor })
  expect(first.output + second.output + rest.output).toBe(whole)

  // A cursor in the middle of the emoji starts at the next character and never
  // hands back half a sequence.
  const inside = tasks.read({ id: started.id, cursor: 63 })
  expect(inside.output.includes('\uFFFD')).toBe(false)
  expect(inside.output.startsWith('b')).toBe(true)
  expect(inside.cursor).toBeGreaterThan(63)
})

test('a missing out.log is reported as missing bytes, not silently zero', async () => {
  const { tasks, work, dir } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', "process.stdout.write('gone soon')"],
    cwd: work,
  })
  await waitFor(() => tasks.read({ id: started.id }).endedAt !== null, 15_000, 'the task to finish')
  rmSync(join(dir, started.id, 'out.log'), { force: true })
  const read = tasks.read({ id: started.id })
  expect(read.size).toBe(0)
  expect(read.missingBytes).toBeGreaterThan(0)
  expect(statSync(join(dir, started.id)).isDirectory()).toBe(true)
})
