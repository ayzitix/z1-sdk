/**
 * Background tasks: the lifecycle, the byte cursor and the bounds.
 *
 * These are the cases the old in-memory table pinned (start → read by cursor →
 * exit, the drain-on-close rule, the list shape) ported to the file-backed
 * store, plus the refusals the tool turns into `E_*` lines. The assertions are
 * about the file and the process: `out.log` on disk, the record's state, a pid
 * that must be gone.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, expect, test, vi } from 'vitest'

// Every case here spawns real processes; on a loaded Windows box the 5 s
// default turns an honest pass into a flake.
vi.setConfig({ testTimeout: 30_000 })

import type { BackgroundTaskSnapshot } from '../src/index.ts'
import {
  BackgroundTasks,
  MAX_OUTPUT_CHUNK,
  backgroundLogBytes,
  killBackgroundGroups,
  liveBackgroundGroupPids,
  readBackgroundTaskRecord,
} from '../src/index.ts'
import { isAlive, removeDir, sleep, tempDir, waitFor } from './background-fixture.ts'

interface Harness {
  tasks: BackgroundTasks
  dir: string
  work: string
}

interface HarnessOptions {
  maxTasks?: number
  maxLogBytes?: number
  keepLogBytes?: number
  shortExitGraceMs?: number
}

const open: Harness[] = []

function harness(options: HarnessOptions = {}): Harness {
  const dir = tempDir()
  const work = tempDir('z1-bg-work-')
  const harnessed = { tasks: new BackgroundTasks({ dir, ...options }), dir, work }
  open.push(harnessed)
  return harnessed
}

afterEach(async () => {
  for (const item of open.splice(0)) {
    await item.tasks.dispose()
    removeDir(item.dir)
    removeDir(item.work)
  }
  // Backstop: a test that failed mid-way must not leave a group running.
  killBackgroundGroups()
})

/** Read until the task has ended, whatever the status said in between. */
async function settled(tasks: BackgroundTasks, id: string): Promise<BackgroundTaskSnapshot> {
  await waitFor(() => tasks.read({ id }).endedAt !== null, 15_000, `task ${id} to settle`)
  return tasks.read({ id })
}

test('a task runs, prints, exits and is read by byte cursor', async () => {
  const { tasks, work } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', "console.log('one'); console.error('two')"],
    cwd: work,
  })
  expect(started.id).toMatch(/^bg_[0-9a-f]{8}$/)

  const finished = await settled(tasks, started.id)
  expect(finished.status).toBe('exited')
  expect(finished.exitCode).toBe(0)
  expect(finished.output).toContain('one')
  // stdout and stderr share one stream, like a terminal.
  expect(finished.output).toContain('two')
  expect(finished.size).toBe(Buffer.byteLength(finished.output))

  // The log is the truth, and it is on disk, readable without a run.
  const logPath = join(tasks.dir, started.id, 'out.log')
  expect(readFileSync(logPath, 'utf8')).toBe(finished.output)
  // The store is gitignored by construction: a dev server prints tokens.
  expect(readFileSync(join(tasks.dir, '.gitignore'), 'utf8')).toBe('*\n!.gitignore\n')

  // The cursor is absolute bytes: a second read from it returns nothing new.
  const next = tasks.read({ id: started.id, cursor: finished.cursor })
  expect(next.output).toBe('')
  expect(next.cursor).toBe(finished.cursor)
  expect(next.more).toBe(false)
})

test('two reads with the default limit are disjoint and add up to the whole stream', async () => {
  const { tasks, work } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', "process.stdout.write('x'.repeat(200*1024))"],
    cwd: work,
  })
  const finished = await settled(tasks, started.id)
  expect(finished.size).toBe(200 * 1024)

  const first = tasks.read({ id: started.id })
  const second = tasks.read({ id: started.id, cursor: first.cursor })
  const third = tasks.read({ id: started.id, cursor: second.cursor })
  const fourth = tasks.read({ id: started.id, cursor: third.cursor })

  expect(first.output).toHaveLength(MAX_OUTPUT_CHUNK)
  expect(first.more).toBe(true)
  // `cursor' = cursor + bytes returned`, never `cursor + limit`.
  expect(second.cursor).toBe(first.cursor + Buffer.byteLength(second.output))
  const total = first.output + second.output + third.output + fourth.output
  expect(total.length).toBe(200 * 1024)
  expect(new Set(total)).toEqual(new Set(['x']))
  expect(fourth.output.length).toBe(200 * 1024 - 3 * MAX_OUTPUT_CHUNK)
  expect(fourth.more).toBe(false)
  expect(fourth.cursor).toBe(finished.size)
})

test('a cursor before the retained window succeeds and says what it lost', async () => {
  const { tasks, work } = harness({ maxLogBytes: 4 * 1024, keepLogBytes: 1024 })
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', "process.stdout.write('z'.repeat(20*1024))"],
    cwd: work,
  })
  const done = await settled(tasks, started.id)
  expect(done.droppedBytes).toBeGreaterThan(0)
  // The cursor is echoed verbatim, the total dropped is named, and the read is
  // a success: a model can do nothing about the lost head.
  const truncated = tasks.read({ id: started.id, cursor: 0, limit: 64 })
  expect(truncated.truncated).toBe(true)
  expect(truncated.droppedBytes).toBe(done.droppedBytes)
  expect(truncated.cursor).toBe(done.droppedBytes + 64)
  expect(truncated.output).toBe('z'.repeat(64))
  // `droppedBytes + out.log size` is always `size`.
  expect(done.droppedBytes + backgroundLogBytes(tasks.dir, started.id)).toBe(done.size)
})

test('a cursor past the end is reported, not clamped into a lie', async () => {
  const { tasks, work } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', "process.stdout.write('short')"],
    cwd: work,
  })
  const finished = await settled(tasks, started.id)
  const past = tasks.read({ id: started.id, cursor: finished.size + 1_000_000 })
  expect(past.output).toBe('')
  expect(past.cursor).toBe(finished.size)
  expect(past.more).toBe(false)
  expect(past.truncated).toBe(false)
})

test('a poller never sees the exit before the output streams are drained', async () => {
  const { tasks, work } = harness()
  // An escaped grandchild (its own process group, so the group sweep after the
  // leader's exit misses it) inherits the stdout pipe and writes into it after
  // the leader is reaped. Those bytes reach the host between `exit` and
  // `close`, which is the window a terminal status published on `exit` would
  // close early.
  const script = [
    "const { spawn } = require('node:child_process')",
    "spawn(process.execPath, ['-e', \"setTimeout(() => process.stdout.write('late-write\\\\n'), 150)\"], { detached: true, stdio: 'inherit' })",
    "process.stdout.write('leader-before-exit\\n')",
    'setTimeout(() => process.exit(0), 40)',
  ].join('; ')

  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', script],
    cwd: work,
  })

  let terminal: BackgroundTaskSnapshot | undefined
  let early = 0
  const deadline = Date.now() + 15_000
  while (terminal === undefined) {
    const snapshot = tasks.read({ id: started.id, cursor: 0 })
    const late = snapshot.output.includes('late-write')
    if (snapshot.status === 'exited' || snapshot.status === 'killed') {
      // The terminal status is what a poller stops on: every byte, including the
      // one written after the leader died, must already be there.
      if (!late) early += 1
      terminal = snapshot
      break
    }
    if (Date.now() > deadline) throw new Error('task never reached a terminal status')
    await sleep(5)
  }
  expect(early).toBe(0)
  expect(terminal?.output).toContain('leader-before-exit')
  expect(terminal?.output).toContain('late-write')
  // Output stays readable after the exit, from the start and from the end.
  expect(tasks.read({ id: started.id, cursor: 0 }).output).toContain('late-write')
  expect(tasks.read({ id: started.id, cursor: terminal?.size ?? 0 }).output).toBe('')
})

test('a command that exits within the grace is reported by start, with its stderr', async () => {
  // A deliberately generous grace: the assertion is about the *reply*, and a
  // loaded machine must not turn it into a flake.
  const { tasks, work, dir } = harness({ shortExitGraceMs: 5_000 })
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', "console.error('cannot find ./config.mjs'); process.exit(1)"],
    cwd: work,
  })
  expect(started.status).toBe('exited')
  expect(started.exitCode).toBe(1)
  expect(started.output).toContain('cannot find ./config.mjs')
  // No record is left `running`: the failure is a fact, not a task to poll.
  const record = readBackgroundTaskRecord(join(dir, started.id))
  expect(record?.state).toBe('exited')
  expect(record?.endedAt).not.toBeNull()
})

test('a command that does not exist is E_NO_SPAWN with the ENOENT sentence', async () => {
  const { tasks, work, dir } = harness()
  await expect(
    tasks.start({ command: 'z1-no-such-executable-xyz', args: [], cwd: work }),
  ).rejects.toThrow(/^E_NO_SPAWN ENOENT — no executable named "z1-no-such-executable-xyz"/)
  // Nothing was left behind: no record, no directory.
  expect(readdirSync(dir).filter((entry) => entry.startsWith('bg_'))).toEqual([])
})

test('the task cap is a refusal that names the way out, and stopping makes room', async () => {
  const { tasks, work } = harness({ maxTasks: 2 })
  const one = await tasks.start({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: work,
  })
  const two = await tasks.start({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: work,
  })
  await expect(
    tasks.start({ command: process.execPath, args: ['-e', '0'], cwd: work }),
  ).rejects.toThrow(/^E_TOO_MANY 2 tasks are already running/)
  await tasks.stop({ id: one.id, signal: 'SIGKILL' })
  const three = await tasks.start({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: work,
  })
  expect(three.status).toBe('running')
  await tasks.stop({ id: two.id, signal: 'SIGKILL' })
})

test('an unknown task id is an error naming the id, not a silent empty result', async () => {
  const { tasks } = harness()
  expect(() => tasks.read({ id: 'bg_deadbeef' })).toThrow(/^E_UNKNOWN_ID no task "bg_deadbeef"/)
  await expect(tasks.stop({ id: 'bg_deadbeef' })).rejects.toThrow(
    /^E_UNKNOWN_ID no task "bg_deadbeef"/,
  )
})

test('a cursor and a limit that are not integers are refused, not coerced', async () => {
  const { tasks, work } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', '0'],
    cwd: work,
  })
  expect(() => tasks.read({ id: started.id, cursor: 1.5 })).toThrow(
    /^E_CURSOR background\.output\.cursor must be at least 0/,
  )
  expect(() => tasks.read({ id: started.id, cursor: -1 })).toThrow(/^E_CURSOR/)
  expect(() => tasks.read({ id: started.id, limit: 0 })).toThrow(/^E_LIMIT/)
})

test('list shows every task with its state and size, and never a body', async () => {
  const { tasks, work } = harness()
  const running = await tasks.start({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: work,
  })
  const quick = await tasks.start({
    command: process.execPath,
    args: ['-e', "console.log('quick'); process.exit(3)"],
    cwd: work,
  })
  // `start` waits a short grace for an early exit but does not guarantee one on
  // a loaded machine, so the listing is taken once the fact is in the record.
  await settled(tasks, quick.id)
  const list = tasks.list()
  expect(list.map((task) => task.id).sort()).toEqual([running.id, quick.id].sort())
  const finished = list.find((task) => task.id === quick.id)
  expect(finished?.status).toBe('exited')
  expect(finished?.exitCode).toBe(3)
  expect(finished?.size).toBeGreaterThan(0)
  expect(list.every((task) => task.output === '')).toBe(true)
})

test('dispose stops a running task and leaves its record settled, not running', async () => {
  const { tasks, work, dir } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: work,
  })
  const pid = started.pid
  expect(isAlive(pid)).toBe(true)

  await tasks.dispose()
  expect(tasks.list()).toEqual([])
  await waitFor(() => !isAlive(pid), 5_000, 'the child to die')
  expect(isAlive(pid)).toBe(false)
  const record = readBackgroundTaskRecord(join(dir, started.id))
  expect(record?.state).toBe('killed')
  expect(record?.stoppedBy).toBe('run-end')
  expect(record?.endedAt).not.toBeNull()
})

test("disposing one worker leaves a sibling worker's task running", async () => {
  // One process hosts a worker per module, each with its own store object over
  // the same `.z1/bg`. Disposing one must not end the other's server.
  const { tasks, work, dir } = harness()
  const sibling = new BackgroundTasks({ dir })
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: work,
  })
  // The sibling has to know the record exists before it disposes.
  expect(sibling.list().map((task) => task.id)).toContain(started.id)
  await sibling.dispose()
  expect(isAlive(started.pid)).toBe(true)
  expect(tasks.read({ id: started.id }).status).toBe('running')
})

test('a read does not stop the task: a turn never ends another turn\'s work', async () => {
  const { tasks, work } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: work,
  })
  tasks.read({ id: started.id })
  expect(tasks.read({ id: started.id }).status).toBe('running')
  expect(isAlive(started.pid)).toBe(true)
})

test('every live group is in the exit-hook registry, and the sync reaper kills it', async () => {
  const { tasks, work } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: work,
  })
  const pid = started.pid as number
  expect(liveBackgroundGroupPids()).toContain(pid)

  // This is exactly what `process.on('exit')` runs: an exit listener cannot
  // await, so the hook SIGKILLs the groups and returns. Without it a SIGKILL of
  // z1 would leak every child it ever started.
  const reaped = killBackgroundGroups('SIGKILL')
  expect(reaped).toContain(pid)
  expect(liveBackgroundGroupPids()).toEqual([])
  await waitFor(() => !isAlive(pid), 5_000, 'the group to die')
  expect(isAlive(pid)).toBe(false)
  // The record still exists on disk: the next z1 has to know what happened.
  expect(existsSync(join(tasks.dir, started.id, 'task.json'))).toBe(true)
})
