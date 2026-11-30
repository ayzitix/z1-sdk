/**
 * Unit tests for the brokered `process.run` primitives that the capability
 * fixture cannot reach: ordered output segments, child stdin, and the two facts
 * a run's result is built on.
 *
 * `process.run` returns one flat string per stream, which cannot say whether a
 * line came before or after the other stream; `segments` keeps the order the
 * process actually wrote in.
 *
 * The other half is the deadline. A run ends on the child's `exit` plus the
 * pipes that belong to it — never on `close` alone, which a grandchild holding
 * the inherited handles can put off forever — and a deadline kills the whole
 * tree, not just the leader it was handed.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, test } from 'vitest'

import { killAllRunProcesses, PROCESS_KILL_GRACE_MS, runProcess } from '../src/process-run.ts'

function baseOptions(extra: Partial<Parameters<typeof runProcess>[2]> = {}) {
  return {
    cwd: process.cwd(),
    env: { PATH: process.env['PATH'] ?? '' },
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
    ...extra,
  }
}

/** True when `pid` is still a live process (signal 0 probe). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'EPERM'
  }
}

/** Poll for a dead pid: a kill is requested long before the process table agrees. */
async function waitForDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!isAlive(pid)) return true
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** `taskkill /T /F` on Windows, SIGKILL elsewhere: the cleanup a stray tree needs. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

/** Poll for the pid a child writes as one of its first acts. */
async function readPidWhenWritten(path: string, timeoutMs = 10_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const text = readFileSync(path, 'utf8').trim()
      if (text.length > 0) return Number(text)
    } catch {
      // Not yet: the child has not reached its first statement.
    }
    if (Date.now() > deadline) throw new Error(`expected ${path} to hold a pid`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/**
 * Await a run, and fail the test if it does not settle.
 *
 * The defect this guards is a promise that never resolves: without the guard the
 * spec would wait for vitest's 30 s timeout and say nothing about where it hung.
 */
async function settlesWithin<T>(pending: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what} did not settle within ${ms} ms`))
    }, ms)
  })
  try {
    return await Promise.race([pending, guard])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * A leader whose grandchild keeps the two pipes it inherited open.
 *
 * `detached` is platform-dependent because the way a grandchild survives its
 * parent differs: on Windows a child that is *not* detached is killed with its
 * parent by libuv's job object, so only a detached one can outlive the exit and
 * hold the pipes past it; on POSIX the kill comes from the child's process
 * group, which a detached grandchild would escape, so there it stays in the
 * group where the group signal reaches it.
 */
function heldPipeChild(
  dir: string,
  script: readonly string[],
  grandchildScript = 'setInterval(() => {}, 1_000)',
): string {
  const path = join(dir, 'child.js')
  writeFileSync(
    path,
    [
      "const { spawn } = require('node:child_process')",
      "const { writeFileSync } = require('node:fs')",
      `const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'inherit', detached: ${process.platform === 'win32'} })`,
      'grandchild.unref()',
      `writeFileSync(${JSON.stringify(join(dir, 'grandchild.pid'))}, String(grandchild.pid))`,
      ...script,
      '',
    ].join('\n'),
    'utf8',
  )
  return path
}

/** Every test awaits its run; anything a failing one left behind is swept here. */
afterEach(async () => {
  await killAllRunProcesses()
})

test('segments keep the order the process wrote stdout and stderr in', async () => {
  // The writes are spread over time so the kernel delivers each one as its own
  // chunk: adjacent chunks of one stream are merged into a single segment.
  const script = [
    "process.stdout.write('one')",
    "setTimeout(() => process.stderr.write('two'), 60)",
    "setTimeout(() => process.stdout.write('three'), 120)",
  ].join(';')

  const result = await runProcess(process.execPath, ['-e', script], baseOptions())

  expect(result.code).toBe(0)
  expect(result.segments.map((segment) => segment.stream)).toEqual([
    'stdout',
    'stderr',
    'stdout',
  ])
  expect(result.segments.map((segment) => segment.text)).toEqual(['one', 'two', 'three'])
  expect(result.segments.map((segment) => segment.bytes)).toEqual([3, 3, 5])
  expect(result.segments.every((segment) => segment.binary === false)).toBe(true)
  // The flat strings are only a convenience view of the same bytes.
  expect(result.stdout).toBe('onethree')
  expect(result.stderr).toBe('two')
})

test('stdin is written to the child and then closed', async () => {
  const result = await runProcess(
    process.execPath,
    ['-e', 'process.stdin.pipe(process.stdout)'],
    baseOptions({ stdin: 'hello from the host\n' }),
  )

  expect(result.code).toBe(0)
  expect(result.stdout).toBe('hello from the host\n')
  expect(result.timedOut).toBe(false)
  expect(result.outputLimit).toBe(false)
})

test('a run that finishes on its own resolves through the exit path with its own status', async () => {
  // The result is built on `exit` now, so the fields every caller reads have to
  // survive it unchanged: a normal exit code, the signal being absent, and the
  // bytes of both streams.
  const script = "process.stdout.write('out');process.stderr.write('err');process.exitCode = 3"

  const result = await settlesWithin(
    runProcess(process.execPath, ['-e', script], baseOptions()),
    10_000,
    'a run that exits on its own',
  )

  expect(result.code).toBe(3)
  expect(result.signal).toBe(null)
  expect(result.stdout).toBe('out')
  expect(result.stderr).toBe('err')
  expect(result.truncated).toBe(false)
  expect(result.timedOut).toBe(false)
  expect(result.outputLimit).toBe(false)
  expect(result.cancelled).toBeUndefined()
  expect(result.durationMs).toBeGreaterThanOrEqual(0)
})

test('a child that traps the graceful signal is killed anyway, and only after the grace', async () => {
  const deadlineMs = 400
  const script = "process.on('SIGTERM', () => {});setInterval(() => {}, 1_000)"

  const result = await settlesWithin(
    runProcess(process.execPath, ['-e', script], baseOptions({ timeoutMs: deadlineMs })),
    10_000,
    'a run whose child traps the graceful signal',
  )

  expect(result.timedOut).toBe(true)
  // The polite signal came first and was ignored, so the kill the caller is told
  // about arrives a grace after the deadline and not a moment before it: a
  // deadline that settles on the polite stage would not have one.
  expect(result.durationMs).toBeGreaterThanOrEqual(deadlineMs + PROCESS_KILL_GRACE_MS - 100)
  // Killed rather than exited: the trailing SIGKILL on POSIX, `taskkill /F` —
  // which reports its own exit code — on Windows.
  expect(result.code).not.toBe(0)
  expect(result.code !== null || result.signal !== null).toBe(true)
  if (process.platform !== 'win32') {
    expect(result.signal).toBe('SIGKILL')
  }
}, 30_000)

test('a grandchild holding the inherited pipe cannot outlive the deadline, nor hold the result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'z1-held-pipe-'))
  const script = heldPipeChild(dir, ['setInterval(() => {}, 1_000)'])
  let grandchild: number | undefined
  try {
    // The leader keeps running to its deadline with a grandchild of its own
    // holding both pipes: `close` cannot fire for this run at all until the
    // grandchild is gone, so the deadline has to reach the whole tree.
    const run = runProcess(process.execPath, [script], baseOptions({ timeoutMs: 1_000 }))
    grandchild = await readPidWhenWritten(join(dir, 'grandchild.pid'))
    const result = await settlesWithin(run, 10_000, 'a run whose pipes a grandchild holds')

    expect(result.timedOut).toBe(true)
    expect(result.durationMs).toBeGreaterThanOrEqual(1_000)
    // The deadline, one grace and one kill per stage — not the half hour a hung
    // hook used to cost.
    expect(result.durationMs).toBeLessThan(1_000 + PROCESS_KILL_GRACE_MS + 5_000)
    // The tree went, not just the leader it was handed.
    expect(await waitForDead(grandchild)).toBe(true)
  } finally {
    killTree(grandchild)
    await killAllRunProcesses()
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 30_000)

test('a child that exits while a grandchild holds its pipes settles on the exit, not on the pipe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'z1-exit-held-pipe-'))
  const script = heldPipeChild(dir, ["process.stdout.write('done')", 'process.exit(0)'])
  let grandchild: number | undefined
  try {
    // The child is gone within milliseconds and the grandchild keeps the pipes
    // open afterwards. The result is the child's, so it cannot be held hostage
    // by a writer that is not part of the run: this settles on the exit and the
    // drain, long before the ten-second deadline.
    const run = runProcess(process.execPath, [script], baseOptions({ timeoutMs: 10_000 }))
    grandchild = await readPidWhenWritten(join(dir, 'grandchild.pid'))
    const result = await settlesWithin(run, 8_000, 'a run whose child exited with its pipes held')

    expect(result.code).toBe(0)
    expect(result.signal).toBe(null)
    expect(result.timedOut).toBe(false)
    expect(result.stdout).toBe('done')
    expect(result.durationMs).toBeLessThan(5_000)
  } finally {
    killTree(grandchild)
    await killAllRunProcesses()
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 30_000)

test('a grandchild that keeps writing cannot hold the result open either', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'z1-chatty-held-pipe-'))
  const script = heldPipeChild(
    dir,
    ["process.stdout.write('done')", 'process.exit(0)'],
    "setInterval(() => process.stdout.write('.'), 50)",
  )
  let grandchild: number | undefined
  try {
    // Bytes arriving after the exit extend the drain, so a writer that never
    // stops would extend it forever: the window has one total budget, and the
    // run settles on it.
    const run = runProcess(process.execPath, [script], baseOptions({ timeoutMs: 30_000 }))
    grandchild = await readPidWhenWritten(join(dir, 'grandchild.pid'))
    const result = await settlesWithin(run, 8_000, 'a run whose pipes a chatty grandchild holds')

    expect(result.code).toBe(0)
    expect(result.timedOut).toBe(false)
    // The child's own bytes are in, ahead of the ones that were never its own.
    expect(result.stdout.startsWith('done')).toBe(true)
    expect(result.durationMs).toBeLessThan(6_000)
  } finally {
    killTree(grandchild)
    await killAllRunProcesses()
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 30_000)

test('an abort kills the tree as well, and settles cancelled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'z1-abort-held-pipe-'))
  const script = heldPipeChild(dir, ['setInterval(() => {}, 1_000)'])
  const controller = new AbortController()
  let grandchild: number | undefined
  try {
    // Ctrl-C is a deadline of its own: the hook child is asked to stop, the
    // grandchild holding the pipes is forced with it, and the call cannot wait
    // out the minute-long deadline above it.
    const run = runProcess(
      process.execPath,
      [script],
      baseOptions({ timeoutMs: 60_000, signal: controller.signal }),
    )
    grandchild = await readPidWhenWritten(join(dir, 'grandchild.pid'))
    controller.abort(new Error('test cancel'))

    const result = await settlesWithin(run, 15_000, 'an aborted run whose pipes a grandchild holds')

    expect(result.cancelled).toBe(true)
    expect(result.timedOut).toBe(false)
    expect(await waitForDead(grandchild)).toBe(true)
  } finally {
    killTree(grandchild)
    await killAllRunProcesses()
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 30_000)
