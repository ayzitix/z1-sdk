/**
 * The crash rule: a record names its owner, so a later process knows what it is
 * looking at without a timestamp guess.
 *
 * A `SIGKILL` of z1 runs neither `runtime.close()` nor the `exit` hook, which
 * leaves a record saying `running` and a live process group nobody can reach.
 * The next start reaps it — but only when `host.pid` is gone. That check is the
 * whole safety property: two z1 processes sharing one workspace must never reap
 * each other's live tasks.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

import { afterEach, expect, test, vi } from 'vitest'

// Every case here spawns real processes; on a loaded Windows box the 5 s
// default turns an honest pass into a flake.
vi.setConfig({ testTimeout: 30_000 })

import {
  BACKGROUND_SCHEMA_VERSION,
  BackgroundTasks,
  backgroundTasksDir,
  isTerminalBackgroundState,
  listBackgroundTasks,
  readBackgroundTaskRecord,
  reapOrphanedTasks,
  writeBackgroundTaskRecord,
  type BackgroundTaskRecord,
} from '../src/index.ts'
import { isAlive, removeDir, sleep, tempDir, waitFor } from './background-fixture.ts'

const created: string[] = []
const pids: number[] = []

afterEach(async () => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
    // A killed child can hold its working directory for a moment on Windows;
    // removing the tree before it lets go is an EPERM, not a leak.
    await waitFor(() => !isAlive(pid), 2_000, `pid ${pid} to be gone`).catch(() => undefined)
  }
  for (const dir of created.splice(0)) removeDir(dir)
})

/** A workspace with a `.z1/bg`, plus the directory itself. */
function store(): { workspace: string; dir: string } {
  const workspace = tempDir('z1-bg-crash-')
  created.push(workspace)
  const dir = backgroundTasksDir(workspace)
  mkdirSync(dir, { recursive: true })
  return { workspace, dir }
}

/** A real child that writes a sentinel after `afterMs` unless it is killed. */
function spawnGroupOwner(sentinel: string, afterMs: number): number {
  const script = [
    "const fs = require('node:fs')",
    `setTimeout(() => fs.writeFileSync(${JSON.stringify(sentinel.replace(/\\/g, '/'))}, 'x'), ${afterMs})`,
    'setInterval(()=>{},1000)',
  ].join('; ')
  const child = spawn(process.execPath, ['-e', script], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
  const pid = child.pid as number
  pids.push(pid)
  return pid
}

/** A `running` record exactly as a killed host would have left it. */
function orphanRecord(
  dir: string,
  options: { pid: number; pgid: number; hostPid: number; startedAt: number; readCursor?: number },
): BackgroundTaskRecord {
  const id = `bg_${String(options.pid % 0xffffffff).padStart(8, '0').slice(0, 8)}`
  const taskDir = join(dir, id)
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(join(taskDir, 'out.log'), 'orphan-output\n')
  const record: BackgroundTaskRecord = {
    schemaVersion: BACKGROUND_SCHEMA_VERSION,
    id,
    state: 'running',
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: dir,
    cwdLabel: '.',
    pid: options.pid,
    pgid: options.pgid,
    host: { pid: options.hostPid, startedAt: options.startedAt, workspace: dir },
    runId: 'run_test',
    startedAt: options.startedAt,
    endedAt: null,
    exitCode: null,
    signal: null,
    killSignal: null,
    stoppedBy: null,
    droppedBytes: 0,
    retainedBytes: 14,
    capped: false,
    binaryChunks: 0,
    readCursor: options.readCursor ?? 0,
    notified: false,
    revision: 0,
  }
  return writeBackgroundTaskRecord(taskDir, record)
}

/** A pid that is certainly not alive: one this process just waited for. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  const pid = child.pid as number
  await new Promise<void>((resolve) => {
    child.once('exit', () => {
      resolve()
    })
  })
  return pid
}

test('a record whose owner host is dead is reaped, killed and left readable', async () => {
  const { dir } = store()
  const sentinel = join(dir, 'sentinel')
  const pid = spawnGroupOwner(sentinel, 3_000)
  const dead = await deadPid()
  const record = orphanRecord(dir, {
    pid,
    pgid: pid,
    hostPid: dead,
    startedAt: Date.now() - 60_000,
    readCursor: 4,
  })
  expect(isAlive(pid)).toBe(true)

  const lines: string[] = []
  const reaped = await reapOrphanedTasks({ dir, log: (line) => lines.push(line) })
  expect(reaped).toEqual([record.id])

  // One line, naming the id, the pid and the start, the way reaper.ts does.
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(`· reaped background task ${record.id}`)
  expect(lines[0]).toContain(`pid ${pid}`)
  expect(lines[0]).toContain('started ')

  const after = readBackgroundTaskRecord(join(dir, record.id))
  expect(after?.state).toBe('orphaned')
  expect(after?.stoppedBy).toBe('crash')
  expect(after?.signal).toBe('SIGKILL')
  expect(after?.notified).toBe(true)
  expect(after?.endedAt).not.toBeNull()

  // SIGKILL, not SIGTERM: nobody can read a graceful shutdown, and a server
  // that traps SIGTERM would survive one.
  await sleep(3_500)
  expect(existsSync(sentinel)).toBe(false)
  expect(isAlive(pid)).toBe(false)

  // The output is still readable after the sweep: `out.log` is untouched.
  const tasks = new BackgroundTasks({ dir })
  try {
    const read = tasks.read({ id: record.id })
    expect(read.status).toBe('orphaned')
    expect(read.output).toBe('orphan-output\n')
    // The read moved the model's cursor to the end of what it returned, which
    // is what a later notice measures "unread" against.
    expect(read.readCursor).toBe(read.cursor)
    expect(read.readCursor).toBe(14)
  } finally {
    await tasks.dispose()
  }
}, 30_000)

/**
 * A real host process that starts one task and then dies the way the test says.
 *
 * `mode: 'kill'` is a `SIGKILL` of itself — no `exit` listener runs, which is
 * the defect the crash sweep exists for. `mode: 'exit'` is a normal
 * `process.exit(0)` with no `runtime.close()`, which is what the exit hook is
 * for. Both write the task's pid where the test can find it.
 */
function writeHarness(dir: string, mode: 'kill' | 'exit'): string {
  const moduleHref = new URL('../src/background.ts', import.meta.url).href
  const path = join(dir, 'host-harness.mjs')
  const lines = [
    "const fs = await import('node:fs')",
    `const { BackgroundTasks } = await import(${JSON.stringify(moduleHref)})`,
    `const dir = ${JSON.stringify(dir)}`,
    'const tasks = new BackgroundTasks({ dir })',
    'const started = await tasks.start({',
    '  command: process.execPath,',
    "  args: ['-e', 'setInterval(()=>{},1000)'],",
    '  cwd: dir,',
    '})',
    "fs.writeFileSync(process.argv[2], String(started.pid))",
    mode === 'kill' ? "process.kill(process.pid, 'SIGKILL')" : 'process.exit(0)',
  ]
  writeFileSync(path, lines.map((line) => `${line}\n`).join(''))
  return path
}

/** Run a harness to completion and resolve when its process is gone. */
function runHarness(path: string, pidFile: string): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path, pidFile], { stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      resolve({ code, signal })
    })
  })
}

test('the exit hook SIGKILLs a task group when the host exits without closing', async () => {
  const { dir } = store()
  const pidFile = join(dir, 'hook-child.pid')
  const harness = writeHarness(dir, 'exit')
  const result = await runHarness(harness, pidFile)
  expect(result.code).toBe(0)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  pids.push(pid)
  // `process.exit(0)` runs no `runtime.close()`, so only the `exit` listener
  // can have killed this group — the same shape `process-run.ts` installs for
  // one-shot children, which `ProcessTasks` never had.
  await waitFor(() => !isAlive(pid), 5_000, 'the child of an exiting host to die')
  expect(isAlive(pid)).toBe(false)
  // The record is still `running` on disk: an exit listener cannot write.
  const listings = listBackgroundTasks(dir)
  expect(listings).toHaveLength(1)
  expect(listings[0]?.record.state).toBe('running')
  expect(listings[0]?.record.endedAt).toBeNull()
}, 30_000)

test('a SIGKILLed host leaks its child until the next start reaps it by host.pid', async () => {
  const { dir } = store()
  const pidFile = join(dir, 'killed-child.pid')
  const harness = writeHarness(dir, 'kill')
  const result = await runHarness(harness, pidFile)
  // Killed, however the platform spells it: the listener never ran.
  expect(result.signal === 'SIGKILL' || result.code !== 0).toBe(true)

  const pid = Number(readFileSync(pidFile, 'utf8'))
  pids.push(pid)
  // This is the defect, named: no in-process hook can run on SIGKILL, so the
  // child is still there.
  expect(isAlive(pid)).toBe(true)

  // The next start's sweep is what reclaims it — by `host.pid`, not by a
  // timestamp, so a live sibling z1 would have been left alone.
  const lines: string[] = []
  const reaped = await reapOrphanedTasks({ dir, log: (line) => lines.push(line) })
  expect(reaped).toHaveLength(1)
  expect(lines[0]).toContain('· reaped background task bg_')
  await waitFor(() => !isAlive(pid), 5_000, 'the leaked child to die')
  expect(isAlive(pid)).toBe(false)
  const [listing] = listBackgroundTasks(dir)
  expect(listing?.record.state).toBe('orphaned')
  expect(listing?.record.stoppedBy).toBe('crash')
}, 30_000)

test('a record whose host.pid is alive is left completely untouched', async () => {
  const { dir } = store()
  const sentinel = join(dir, 'sentinel-live')
  const pid = spawnGroupOwner(sentinel, 2_000)
  const record = orphanRecord(dir, {
    pid,
    pgid: pid,
    // This process is alive, and its `startedAt` is older than any sweeper's
    // own start — exactly the case a timestamp-only rule gets wrong.
    hostPid: process.pid,
    startedAt: Date.now() - 600_000,
  })
  const before = readBackgroundTaskRecord(join(dir, record.id))

  const lines: string[] = []
  const reaped = await reapOrphanedTasks({ dir, log: (line) => lines.push(line) })
  expect(reaped).toEqual([])
  expect(lines).toEqual([])

  const after = readBackgroundTaskRecord(join(dir, record.id))
  expect(after).toEqual(before)
  expect(after?.state).toBe('running')
  expect(isAlive(pid)).toBe(true)

  // A second sweep is a no-op, and the group still runs: idempotent and safe.
  expect(await reapOrphanedTasks({ dir, log: (line) => lines.push(line) })).toEqual([])
  expect(lines).toEqual([])
  expect(isAlive(pid)).toBe(true)
}, 30_000)

test('the sweep ignores a record that is already terminal, and a broken one', async () => {
  const { dir } = store()
  const dead = await deadPid()
  const pid = spawnGroupOwner(join(dir, 'never'), 60_000)
  const record = orphanRecord(dir, { pid, pgid: pid, hostPid: dead, startedAt: Date.now() })
  writeBackgroundTaskRecord(join(dir, record.id), {
    ...record,
    state: 'exited',
    exitCode: 0,
    endedAt: Date.now(),
  })
  // A crash could leave a half-written record; it must not cause a kill.
  mkdirSync(join(dir, 'bg_0000dead'), { recursive: true })
  writeFileSync(join(dir, 'bg_0000dead', 'task.json'), '{ not json')

  const lines: string[] = []
  const reaped = await reapOrphanedTasks({ dir, log: (line) => lines.push(line) })
  expect(reaped).toEqual([])
  expect(lines).toHaveLength(1)
  expect(lines[0]).toBe('bg · skipped bg_0000dead/task.json (not a task record)')
  // Nothing was signalled: the pid is still ours to kill in `afterEach`.
  expect(isAlive(pid)).toBe(true)
}, 30_000)

test('a terminal state is what the sweep looks for', () => {
  expect(isTerminalBackgroundState('exited')).toBe(true)
  expect(isTerminalBackgroundState('killed')).toBe(true)
  expect(isTerminalBackgroundState('orphaned')).toBe(true)
  expect(isTerminalBackgroundState('running')).toBe(false)
  expect(isTerminalBackgroundState('stopping')).toBe(false)
})

test('the store lists an orphaned task with its size, after a restart', async () => {
  const { dir } = store()
  const dead = await deadPid()
  const pid = spawnGroupOwner(join(dir, 'never2'), 60_000)
  const record = orphanRecord(dir, { pid, pgid: pid, hostPid: dead, startedAt: Date.now() })
  await reapOrphanedTasks({ dir, log: () => {} })
  const listings = listBackgroundTasks(dir)
  const listing = listings.find((entry) => entry.record.id === record.id)
  expect(listing?.record.state).toBe('orphaned')
  expect(listing?.size).toBe(Buffer.byteLength('orphan-output\n'))
  // A `waitFor` keeps the unused import honest and proves the file is still there.
  await waitFor(() => listing !== undefined, 1_000, 'the listing')
  expect(existsSync(listing?.logPath as string)).toBe(true)
}, 30_000)
