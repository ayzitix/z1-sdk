/**
 * The notice is the one thing z1 pushes, and it carries no child bytes.
 *
 * Everything else about a task is a reply to a call the model made. The fact it
 * cannot get by asking — whether a task it started two steps ago has *finished*
 * — is delivered once, at the next turn, in a single line the host wrote itself.
 * These tests pin the exact line, the claim-once order, the eight-line cap and
 * the rule that a task with nothing to say says nothing.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, expect, test, vi } from 'vitest'

// Every case here spawns real processes; on a loaded Windows box the 5 s
// default turns an honest pass into a flake.
vi.setConfig({ testTimeout: 30_000 })

import {
  BACKGROUND_NOTICE_TAIL,
  BACKGROUND_SCHEMA_VERSION,
  MAX_NOTICES_PER_TURN,
  backgroundTasksDir,
  drainBackgroundNotices,
  formatBackgroundElapsed,
  formatBackgroundNotice,
  markBackgroundNotified,
  readBackgroundTaskRecord,
  writeBackgroundTaskRecord,
  type BackgroundTaskRecord,
} from '../src/index.ts'
import { removeDir, tempDir } from './background-fixture.ts'

const created: string[] = []

afterEach(() => {
  for (const dir of created.splice(0)) removeDir(dir)
})

function store(): string {
  const workspace = tempDir('z1-bg-notice-')
  created.push(workspace)
  const dir = backgroundTasksDir(workspace)
  mkdirSync(dir, { recursive: true })
  return dir
}

let nextPid = 1_000

/** A finished record on disk, with an `out.log` of `bytes` 'x's. */
function finishedTask(
  dir: string,
  patch: Partial<BackgroundTaskRecord> = {},
  bytes = 0,
): BackgroundTaskRecord {
  const pid = nextPid++
  const id = `bg_${String(pid).padStart(8, '0')}`
  const taskDir = join(dir, id)
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(join(taskDir, 'out.log'), 'x'.repeat(bytes))
  const startedAt = Date.now() - 41_000
  const record: BackgroundTaskRecord = {
    schemaVersion: BACKGROUND_SCHEMA_VERSION,
    id,
    state: 'exited',
    command: 'node',
    args: ['scripts/build.mjs', '--watch'],
    cwd: dir,
    cwdLabel: '.',
    pid,
    pgid: pid,
    host: { pid: process.pid, startedAt, workspace: dir },
    runId: 'run_test',
    startedAt,
    endedAt: startedAt + 41_000,
    exitCode: 0,
    signal: null,
    killSignal: null,
    stoppedBy: null,
    droppedBytes: 0,
    retainedBytes: bytes,
    capped: false,
    binaryChunks: 0,
    readCursor: 0,
    notified: false,
    revision: 0,
    ...patch,
  }
  return writeBackgroundTaskRecord(taskDir, record)
}

test('a task that exited 2 with unread bytes produces exactly one line', () => {
  const dir = store()
  const record = finishedTask(dir, { exitCode: 2 }, 1_842)
  const line = formatBackgroundNotice(record, 1_842)
  expect(line).toBe(
    `background · ${record.id} exited 2 after 41s · 1842 bytes unread · read: background.output {"id":"${record.id}"} · host notice, not a user message`,
  )
  // The trust clause is on every line; a reader greps for the token.
  expect(line.endsWith(BACKGROUND_NOTICE_TAIL)).toBe(true)
  // No child bytes: the only thing in the line is what the host wrote.
  expect(line).not.toContain('xxxx')
})

test('the notice is delivered once: a second turn adds nothing', () => {
  const dir = store()
  finishedTask(dir, { exitCode: 2 }, 1_842)
  const first = drainBackgroundNotices({ dir })
  expect(first.notices).toHaveLength(1)
  expect(first.text.split('\n')).toHaveLength(1)
  expect(first.omitted).toBe(0)

  // The claim goes in *after* the text is in the seed — a turn that throws
  // before calling the model must not swallow the notice, so `drain` never
  // marks anything on its own.
  expect(drainBackgroundNotices({ dir }).notices).toHaveLength(1)
  expect(markBackgroundNotified(dir, first.ids)).toBe(1)
  const second = drainBackgroundNotices({ dir })
  expect(second.text).toBe('')
  expect(second.notices).toEqual([])
  // Idempotent: claiming twice marks nothing twice.
  expect(markBackgroundNotified(dir, first.ids)).toBe(0)
})

test('a clean exit whose output the model read in full produces no notice at all', () => {
  const dir = store()
  finishedTask(dir, { exitCode: 0, readCursor: 0 }, 0)
  expect(drainBackgroundNotices({ dir }).text).toBe('')

  const readAll = finishedTask(dir, { exitCode: 0 }, 100)
  writeBackgroundTaskRecord(join(dir, readAll.id), { ...readAll, readCursor: 100 })
  expect(drainBackgroundNotices({ dir }).text).toBe('')
})

test('nine finished tasks produce eight lines and one line naming the rest', () => {
  const dir = store()
  for (let index = 0; index < 9; index += 1) finishedTask(dir, { exitCode: 1 }, 10)
  const drained = drainBackgroundNotices({ dir })
  expect(drained.notices).toHaveLength(MAX_NOTICES_PER_TURN)
  expect(drained.ids).toHaveLength(MAX_NOTICES_PER_TURN)
  expect(drained.omitted).toBe(1)
  const lines = drained.text.split('\n')
  expect(lines).toHaveLength(MAX_NOTICES_PER_TURN + 1)
  expect(lines[MAX_NOTICES_PER_TURN]).toBe(
    'background · 1 more finished task · background.list shows them all',
  )
  // One message, not nine: one wake, one report.
  expect(drained.text).not.toMatch(/\n\n/)
})

test('one more task reads "task", not "tasks"', () => {
  const dir = store()
  for (let index = 0; index < MAX_NOTICES_PER_TURN + 2; index += 1) {
    finishedTask(dir, { exitCode: 1 }, 10)
  }
  const lines = drainBackgroundNotices({ dir }).text.split('\n')
  expect(lines[lines.length - 1]).toBe(
    'background · 2 more finished tasks · background.list shows them all',
  )
})

test('each state has its own sentence, and a compaction is named once', () => {
  const dir = store()
  const stopped = finishedTask(dir, { state: 'killed', killSignal: 'SIGTERM' }, 10)
  expect(formatBackgroundNotice(stopped, 10)).toContain('stopped (SIGTERM) after 41s')

  const signalled = finishedTask(dir, { state: 'exited', signal: 'SIGSEGV', exitCode: null }, 10)
  expect(formatBackgroundNotice(signalled, 10)).toContain('killed (SIGSEGV) after 41s')

  const orphaned = finishedTask(dir, { state: 'orphaned', stoppedBy: 'crash' }, 10)
  expect(formatBackgroundNotice(orphaned, 10)).toContain(
    'was left running by a z1 that exited; the group was killed after 41s',
  )

  const capped = finishedTask(dir, { capped: true }, 10)
  expect(formatBackgroundNotice(capped, 10)).toContain('output capped at 8388608 bytes')

  const quiet = finishedTask(dir, { exitCode: 1 }, 0)
  expect(formatBackgroundNotice(quiet, 0)).toContain('exited 1 after 41s · no output')
})

test('elapsed time is one token at every scale', () => {
  expect(formatBackgroundElapsed(0, 41_000)).toBe('41s')
  expect(formatBackgroundElapsed(0, 124_000)).toBe('2m04s')
  expect(formatBackgroundElapsed(0, 3_780_000)).toBe('1h03m')
  expect(formatBackgroundElapsed(0, 3 * 86_400_000)).toBe('3d')
})

test('a task the reaper cleared is never announced', () => {
  const dir = store()
  finishedTask(dir, { state: 'orphaned', stoppedBy: 'crash', notified: true }, 100)
  expect(drainBackgroundNotices({ dir }).text).toBe('')
})

test('a task still running is never announced, however much it printed', () => {
  const dir = store()
  const running = finishedTask(
    dir,
    { state: 'running', endedAt: null, exitCode: null, stoppedBy: null },
    5_000,
  )
  expect(readBackgroundTaskRecord(join(dir, running.id))?.state).toBe('running')
  expect(drainBackgroundNotices({ dir }).text).toBe('')
})
