/**
 * `background.stop` is a signal to the whole group, not to one pid.
 *
 * A dev server is a wrapper script and a worker and a watcher; killing only the
 * leader leaves the port bound. So the assertions here are about *processes*:
 * a sentinel a grandchild would write must not appear, a child that traps
 * SIGTERM must still die, and a task that already exited must not be signalled
 * at all.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, expect, test, vi } from 'vitest'

// Every case here spawns real processes; on a loaded Windows box the 5 s
// default turns an honest pass into a flake.
vi.setConfig({ testTimeout: 30_000 })

import { BackgroundTasks, KILL_GRACE_MS, readBackgroundTaskRecord } from '../src/index.ts'
import { isAlive, removeDir, sleep, tempDir, waitFor } from './background-fixture.ts'

interface Harness {
  tasks: BackgroundTasks
  dir: string
  work: string
}

const open: Harness[] = []

function harness(options: { shortExitGraceMs?: number } = {}): Harness {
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
})

test('stop kills a grandchild, so a wrapper script cannot leave a server behind', async () => {
  const { tasks, work, dir } = harness()
  const grandchildPid = join(work, 'grandchild.pid')
  const sentinel = join(work, 'sentinel')
  const leaderPid = join(work, 'leader.pid')
  // The leader spawns a grandchild in *its own* group (the default for a child
  // of a detached child) that writes a sentinel after 3 s. Only a group signal
  // reaches it. Paths travel in the environment so neither script has to embed
  // one inside a nested string literal.
  const grandchildScript = [
    "const fs = require('node:fs')",
    'fs.writeFileSync(process.env.GRANDCHILD_PID, String(process.pid))',
    "setTimeout(() => fs.writeFileSync(process.env.SENTINEL, 'x'), 3000)",
    'setInterval(()=>{},1000)',
  ].join('; ')
  const script = [
    "const { spawn } = require('node:child_process')",
    "const fs = require('node:fs')",
    'fs.writeFileSync(process.env.LEADER_PID, String(process.pid))',
    `spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' })`,
    'setInterval(()=>{},1000)',
  ].join('; ')

  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', script],
    cwd: work,
    env: {
      LEADER_PID: leaderPid,
      GRANDCHILD_PID: grandchildPid,
      SENTINEL: sentinel,
    },
  })
  await waitFor(() => existsSync(grandchildPid), 10_000, 'the grandchild to start')
  const grandchild = Number(readFileSync(grandchildPid, 'utf8'))
  expect(isAlive(grandchild)).toBe(true)

  const stopped = await tasks.stop({ id: started.id })
  // A signal is a request, so the reply may be `stopping`; the fact is what the
  // record says once the exit lands.
  expect(['stopping', 'killed']).toContain(stopped.status)
  await waitFor(
    () => readBackgroundTaskRecord(join(dir, started.id))?.endedAt !== null,
    10_000,
    'the record to settle',
  )
  const record = readBackgroundTaskRecord(join(dir, started.id))
  expect(record?.state).toBe('killed')
  expect(record?.killSignal === 'SIGTERM' || record?.killSignal === 'SIGKILL').toBe(true)

  // The sentinel is due at +3 s from the grandchild's start. The group signal
  // happened long before, so a live grandchild would write it.
  await sleep(3_500)
  expect(existsSync(sentinel)).toBe(false)
  expect(isAlive(grandchild)).toBe(false)
}, 20_000)

test('a child that traps SIGTERM is still dead after the 2 s grace', async () => {
  const { tasks, work, dir } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: [
      '-e',
      "process.on('SIGTERM', () => {}); setInterval(()=>{},1000)",
    ],
    cwd: work,
  })
  expect(isAlive(started.pid)).toBe(true)

  const stopped = await tasks.stop({ id: started.id })
  if (process.platform === 'win32') {
    // Windows has no group signal and no trappable SIGTERM: `taskkill /T /F`
    // ends the tree immediately, which is why the reply is already the fact.
    expect(stopped.status).toBe('killed')
  } else {
    // The polite signal was ignored, so the tool must say `stopping` and arm
    // the escalation instead of claiming a death it has not seen.
    expect(stopped.status).toBe('stopping')
    expect(stopped.killSignal).toBe('SIGTERM')
  }

  await waitFor(
    () => readBackgroundTaskRecord(join(dir, started.id))?.endedAt !== null,
    KILL_GRACE_MS + 5_000,
    'the trap to lose',
  )
  const record = readBackgroundTaskRecord(join(dir, started.id))
  expect(record?.state).toBe('killed')
  if (process.platform !== 'win32') {
    // The escalation rewrote the record before it sent, so the file says what
    // actually killed the child.
    expect(record?.killSignal).toBe('SIGKILL')
  }
  await waitFor(() => !isAlive(started.pid), 5_000, 'the pid to be gone')
  expect(isAlive(started.pid)).toBe(false)
})

test('an explicit SIGKILL is delivered as one and settles the record', async () => {
  const { tasks, work, dir } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: work,
  })
  const stopped = await tasks.stop({ id: started.id, signal: 'SIGKILL' })
  expect(stopped.killSignal).toBe('SIGKILL')
  await waitFor(() => !isAlive(started.pid), 5_000, 'the child to die')
  const record = readBackgroundTaskRecord(join(dir, started.id))
  expect(record?.state).toBe('killed')
  expect(record?.killSignal).toBe('SIGKILL')
})

test('output written before the stop is still readable from cursor 0 afterwards', async () => {
  const { tasks, work } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', "process.stdout.write('before-death'); setInterval(()=>{},1000)"],
    cwd: work,
  })
  await waitFor(
    () => tasks.read({ id: started.id }).output.includes('before-death'),
    15_000,
    'the line before death',
  )
  // Stopping is not a read: the bytes the caller has not seen stay where they
  // were, so a follow-up read still gets the line a dying process printed.
  await tasks.stop({ id: started.id })
  await waitFor(
    () => tasks.read({ id: started.id }).endedAt !== null,
    10_000,
    'the task to settle',
  )
  const whole = tasks.read({ id: started.id, cursor: 0 })
  expect(whole.output).toBe('before-death')
  expect(whole.status).toBe('killed')
  expect(whole.more).toBe(false)
})

test('stopping a task that already exited sends nothing and is not an error', async () => {
  const { tasks, work, dir } = harness({ shortExitGraceMs: 5_000 })
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', "console.log('done'); process.exit(0)"],
    cwd: work,
  })
  expect(started.status).toBe('exited')

  const stopped = await tasks.stop({ id: started.id })
  expect(stopped.status).toBe('exited')
  expect(stopped.exitCode).toBe(0)
  // Not signalled: the record keeps `stoppedBy: null` and its own exit status,
  // which is what lets the tool answer "already exited (code 0)".
  const record = readBackgroundTaskRecord(join(dir, started.id))
  expect(record?.stoppedBy).toBeNull()
  expect(record?.killSignal).toBeNull()
  expect(record?.state).toBe('exited')

  // A second stop is the same answer, not an error and not a state change.
  const again = await tasks.stop({ id: started.id })
  expect(again.status).toBe('exited')
})

test('an unsupported signal is refused before anything is sent', async () => {
  const { tasks, work } = harness()
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    cwd: work,
  })
  await expect(
    tasks.stop({ id: started.id, signal: 'SIGUSR1' as NodeJS.Signals }),
  ).rejects.toThrow(/^E_ARG background\.stop\.signal must be one of SIGTERM, SIGKILL/)
  expect(isAlive(started.pid)).toBe(true)
})
