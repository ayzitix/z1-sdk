/**
 * One environment allow-list for `shell` and for background tasks.
 *
 * `ProcessTasks` used to carry its own hand-written list, which had drifted: no
 * `TMP`, no `TEMP`, no `LC_*`, no Windows names. A background task spawned by
 * module code must be no looser than a `process.run` child — and must not be
 * *different* either, or a locale-dependent build behaves one way under `shell`
 * and another under `background.start`.
 */

import { readdirSync } from 'node:fs'

import { afterEach, expect, test, vi } from 'vitest'

// Every case here spawns real processes; on a loaded Windows box the 5 s
// default turns an honest pass into a flake.
vi.setConfig({ testTimeout: 30_000 })

import { BackgroundTasks, baseProcessEnv, runProcess } from '../src/index.ts'
import { removeDir, tempDir, waitFor } from './background-fixture.ts'

const open: { tasks: BackgroundTasks; dir: string; work: string }[] = []
const saved: Record<string, string | undefined> = {}

afterEach(async () => {
  for (const item of open.splice(0)) {
    await item.tasks.dispose()
    removeDir(item.dir)
    removeDir(item.work)
  }
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function setEnv(key: string, value: string | undefined): void {
  if (!(key in saved)) saved[key] = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

function harness(): { tasks: BackgroundTasks; dir: string; work: string } {
  const dir = tempDir()
  const work = tempDir('z1-bg-work-')
  const item = { tasks: new BackgroundTasks({ dir }), dir, work }
  open.push(item)
  return item
}

/** Print the child's whole environment, one `KEY=value` per line, sorted. */
const PRINT_ENV = "console.log(Object.keys(process.env).sort().join('\\n'))"

async function taskEnvironment(
  tasks: BackgroundTasks,
  work: string,
  env?: Record<string, string>,
): Promise<Set<string>> {
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', PRINT_ENV],
    cwd: work,
    ...(env === undefined ? {} : { env }),
  })
  await waitFor(() => tasks.read({ id: started.id }).endedAt !== null, 15_000, 'the task to finish')
  const output = tasks.read({ id: started.id }).output
  return new Set(output.split('\n').filter((line) => line.length > 0))
}

test('a task sees PATH, HOME, TZ and LC_ALL, and none of the secrets', async () => {
  setEnv('LC_ALL', 'C')
  setEnv('TZ', 'UTC')
  setEnv('Z1_DB', '/tmp/z1.db')
  setEnv('OPENAI_API_KEY', 'sk-test')
  setEnv('RIVER_API_KEY', 'river-test')
  setEnv('GITHUB_TOKEN', 'gh-test')
  setEnv('AWS_SECRET_ACCESS_KEY', 'aws-test')
  const { tasks, work } = harness()

  const keys = await taskEnvironment(tasks, work)
  expect(keys.has('PATH')).toBe(true)
  if (process.env['HOME'] !== undefined) expect(keys.has('HOME')).toBe(true)
  expect(keys.has('TZ')).toBe(true)
  // `LC_*` is a prefix on the one allow-list; the old task list had no locales
  // at all, which is exactly the drift this test pins.
  expect(keys.has('LC_ALL')).toBe(true)

  for (const secret of [
    'Z1_DB',
    'OPENAI_API_KEY',
    'RIVER_API_KEY',
    'GITHUB_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
  ]) {
    expect(keys.has(secret)).toBe(false)
  }
  expect([...keys].some((key) => key.startsWith('Z1_'))).toBe(false)
  expect([...keys].some((key) => key.startsWith('AWS_'))).toBe(false)
})

test('shell and a task get the same allow-list from the same host', async () => {
  setEnv('LC_ALL', 'C')
  setEnv('OPENAI_API_KEY', 'sk-test')
  const { tasks, work } = harness()

  const taskKeys = await taskEnvironment(tasks, work)
  const shell = await runProcess(process.execPath, ['-e', PRINT_ENV], {
    cwd: work,
    env: baseProcessEnv(),
    timeoutMs: 15_000,
    maxOutputBytes: 1024 * 1024,
  })
  expect(shell.code).toBe(0)
  const shellKeys = new Set(shell.stdout.split('\n').filter((line) => line.length > 0))

  // Set equality, both ways: the two tools must not disagree about one variable.
  expect([...taskKeys].sort()).toEqual([...shellKeys].sort())
  expect(shellKeys.has('OPENAI_API_KEY')).toBe(false)
})

test('request.env is merged over the allow-list and cannot remove an inherited key', async () => {
  setEnv('LC_ALL', 'C')
  const { tasks, work } = harness()
  const script =
    "console.log(JSON.stringify({ port: process.env.PORT, nodeEnv: process.env.NODE_ENV, path: process.env.PATH ? 'yes' : 'no' }))"
  const started = await tasks.start({
    command: process.execPath,
    args: ['-e', script],
    cwd: work,
    env: { PORT: '3001', NODE_ENV: 'production' },
  })
  await waitFor(() => tasks.read({ id: started.id }).endedAt !== null, 15_000, 'the task to finish')
  const parsed = JSON.parse(tasks.read({ id: started.id }).output.trim()) as Record<string, string>
  expect(parsed['port']).toBe('3001')
  expect(parsed['nodeEnv']).toBe('production')
  // Nothing a caller passes can drop PATH: a task that cannot resolve its own
  // command is not a task.
  expect(parsed['path']).toBe('yes')
})

test('an environment key that is not a variable name is refused before the spawn', async () => {
  const { tasks, work, dir } = harness()
  await expect(
    tasks.start({
      command: process.execPath,
      args: ['-e', '0'],
      cwd: work,
      env: { 'BAD=KEY': 'x' },
    }),
  ).rejects.toThrow(/^E_ENV background\.start\.env\.BAD=KEY is not a variable name/)
  expect(readdirSync(dir).filter((entry) => entry.startsWith('bg_'))).toEqual([])
})

test('baseProcessEnv refuses a key with a NUL or an equals sign, which is the one rule', () => {
  expect(() => baseProcessEnv({ 'A=B': 'x' })).toThrow(/invalid environment variable name/)
  expect(() => baseProcessEnv({ 'A\u0000B': 'x' })).toThrow(/invalid environment variable name/)
  // An allowed name goes through, over the inherited value.
  expect(baseProcessEnv({ PORT: '3001' })['PORT']).toBe('3001')
  // A task spawned in this workspace inherits PATH even with no override.
  expect(baseProcessEnv()['PATH']).toBeDefined()
})
