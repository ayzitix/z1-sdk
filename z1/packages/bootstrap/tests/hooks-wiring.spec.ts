/**
 * The two decisions the hook layer makes at the run's boundary (§D.1, §C.4).
 *
 * **Order.** The hooks decorator is the outermost link of the run's tool chain,
 * above checkpoints as well as `tool.create`, MCP, `env.keys` and the installed
 * tools. Only one decorator can hold that position and it is this one, because a
 * `PreToolUse` deny is worthless if it still costs the person a checkpoint: the
 * capture would have copied the file's bytes, written a manifest, bumped the
 * index and left an entry for a write that never happened, so a rewind would
 * report a revision no tool ever made. The store creates nothing on its own
 * (`createCheckpointStore` does no I/O), so a denied call that leaves no
 * `.z1/checkpoints/` at all — no index, no blob — is the assertion.
 *
 * That assertion is only as strong as the `mutations` declaration reaching the
 * checkpoint layer, and every decorator under the hooks now forwards it:
 * `env.keys`, the installed tools, MCP, skills and `tool.create` answer their own
 * names and pass the inner declaration on, and the module composite routes it to
 * the member that owns the name. So a chain with checkpoints above hooks leaves
 * one entry and one blob for a `write` that never ran, and the first spec fails
 * on that order — which is the defect it is here to keep from coming back.
 *
 * **Cancellation.** The run's own signal cancels its hook children. It is the
 * signal the caller hands `runGraph`, passed to `beginRun` as well; a hook is a
 * child with a deadline of its own (10 s by default, 300 s at most), so an
 * interrupt that does not reach it is not an interrupt.
 *
 * @module tests/hooks-wiring
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Json } from '@z1/node'
import { liveRunProcessPids } from '@z1/node-host'
import type { ToolService } from '@z1/runtime'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { createRuntime, loadRuntimeConfig, type Runtime } from '../src/index.ts'

let root: string
const runtimes: Runtime[] = []

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'z1-hooks-wiring-'))
})

afterAll(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

/**
 * A `write` that says which path it changes, like `z1-tools` does, and records
 * the calls that reached it. `mutations` answers `[]` for the spec that is not
 * about checkpoints, so the capture layer has nothing to capture.
 */
function writeTool(workspace: string, declared: boolean): ToolService & { readonly calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    list: async () => [],
    mutations: async (name: string, args: Json) => {
      if (!declared || name !== 'write') return []
      const path = String((args as Record<string, Json>)['path'] ?? '')
      return [{ path, op: 'write' as const }]
    },
    call: async (name: string, args: Json): Promise<Json> => {
      calls.push(name)
      const record = args as Record<string, Json>
      writeFileSync(join(workspace, String(record['path'] ?? '')), String(record['content'] ?? ''), 'utf8')
      return `wrote ${String(record['path'] ?? '')}`
    },
  }
}

interface Hooked {
  readonly workspace: string
  readonly file: string
}

/**
 * A workspace with one existing source file and a hooks file whose `PreToolUse`
 * hook for `write` is `script`.
 *
 * The hooks file is named through `Z1_HOOKS_FILE`, so the load is explicit and
 * needs no trust record; the checkpoint key is pinned outside the workspace so a
 * capture can never write into the developer's `~/.z1`.
 */
function workspaceFor(label: string, script: string, extra: Record<string, unknown> = {}): Hooked {
  const workspace = join(root, label)
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(join(workspace, 'src', 'a.ts'), 'export const value = 1\n', 'utf8')
  const file = join(workspace, 'hooks.json')
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      hooks: {
        PreToolUse: [
          {
            matcher: 'write',
            hooks: [{ type: 'argv', command: process.execPath, args: [script], ...extra }],
          },
        ],
      },
    }),
    'utf8',
  )
  return { workspace, file }
}

/** The runtime a run of this workspace gets; every one is closed by `afterAll`. */
async function runtimeFor(hooked: Hooked): Promise<Runtime> {
  const runtime = await createRuntime(
    loadRuntimeConfig({
      cwd: hooked.workspace,
      env: {
        Z1_HOOKS_FILE: hooked.file,
        Z1_CHECKPOINT_KEY: join(root, 'checkpoint.key'),
        // The installed tools and `tool.create` are not what this spec is about;
        // turning them off leaves the two outer decorators and the run's own
        // service in the chain.
        Z1_INSTALLED_TOOLS: '0',
        Z1_TOOL_CREATOR: '0',
      },
      overrides: {
        dbPath: join(hooked.workspace, 'runs.db'),
        graphsPath: join(hooked.workspace, 'graphs'),
        modulesPath: join(hooked.workspace, 'modules'),
        useMemory: false,
        useModules: false,
      },
    }),
  )
  runtimes.push(runtime)
  return runtime
}

/** A hook program that refuses every call, in one line, and exits 0. */
function denyScript(workspace: string): string {
  const path = join(workspace, 'deny.mjs')
  writeFileSync(
    path,
    "process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'this workspace is read-only' }) + '\\n')\n",
    'utf8',
  )
  return path
}

/** A hook program that writes its pid and never ends on its own. */
function hangScript(workspace: string, pidFile: string): string {
  const path = join(workspace, 'hang.mjs')
  writeFileSync(
    path,
    [
      "import { writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8')`,
      'setInterval(() => {}, 1_000)',
      '',
    ].join('\n'),
    'utf8',
  )
  return path
}

/** Every entry `index.json` names; empty when the store was never created. */
function indexEntries(workspace: string): readonly unknown[] {
  const index = join(workspace, '.z1', 'checkpoints', 'index.json')
  if (!existsSync(index)) return []
  const parsed = JSON.parse(readFileSync(index, 'utf8')) as { entries?: unknown[] }
  return parsed.entries ?? []
}

/** Every checkpoint blob on disk, workspace-relative. */
function blobs(workspace: string): string[] {
  const store = join(workspace, '.z1', 'checkpoints', 'blobs')
  if (!existsSync(store)) return []
  const found: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else found.push(path.slice(workspace.length + 1).split('\\').join('/'))
    }
  }
  walk(store)
  return found
}

/** The pid a child wrote as its first act, or a failure that says it never did. */
async function readWhenWritten(path: string, timeoutMs = 15_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, 'utf8').trim()
      if (text !== '') return Number(text)
    } catch {
      // Not yet: the child has not reached its first statement.
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`${path} was never written`)
}

/** True when the pid still answers a signal 0; EPERM counts as alive. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'EPERM'
  }
}

/**
 * Wait for a killed child to be gone.
 *
 * A killed process is not a dead process: on Windows `TerminateProcess` returns
 * before the pid stops answering, so "the child is dead" has to be polled.
 */
async function waitForDead(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await new Promise<void>((resolve) => setTimeout(resolve, 25))
  }
  return !processAlive(pid)
}

test('a PreToolUse deny leaves no checkpoint entry and no blob', async () => {
  const probe = join(root, 'deny')
  mkdirSync(probe, { recursive: true })
  const hooked = workspaceFor('deny', denyScript(probe))
  const runtime = await runtimeFor(hooked)
  const tools = writeTool(hooked.workspace, true)
  const handle = await runtime.beginRun({
    runId: 'run_denied',
    approval: { request: async () => 'allowed-once' },
    tools,
  })
  try {
    await expect(
      handle.services.tools.call('write', { path: 'src/a.ts', content: 'changed\n' }),
    ).rejects.toThrow(
      'tool "write" was blocked by a PreToolUse hook (PreToolUse[1]): this workspace is read-only',
    )
    // Nothing reached the tool, so nothing may have reached the store either.
    expect(tools.calls).toEqual([])
    expect(indexEntries(hooked.workspace)).toEqual([])
    expect(blobs(hooked.workspace)).toEqual([])
    expect(existsSync(join(hooked.workspace, '.z1', 'checkpoints'))).toBe(false)
  } finally {
    await handle.dispose()
  }
})

test('the run signal kills a hook child instead of waiting out its deadline', async () => {
  const probe = join(root, 'signal')
  mkdirSync(probe, { recursive: true })
  const pidFile = join(probe, 'hook.pid')
  const hooked = workspaceFor('signal', hangScript(probe, pidFile), { timeoutMs: 60_000 })
  const runtime = await runtimeFor(hooked)
  const tools = writeTool(hooked.workspace, false)
  const controller = new AbortController()
  const handle = await runtime.beginRun({
    runId: 'run_cancelled',
    approval: { request: async () => 'allowed-once' },
    tools,
    signal: controller.signal,
  })
  try {
    const started = Date.now()
    const call = handle.services.tools.call('write', { path: 'src/a.ts', content: 'changed\n' })
    const pid = await readWhenWritten(pidFile)
    controller.abort()
    const answer = await call
    const elapsed = Date.now() - started

    // A cancelled hook is never a block: the tool still runs and the model still
    // gets its answer. What the interrupt bought is the wait.
    expect(String(answer)).toContain('wrote src/a.ts')
    expect(tools.calls).toEqual(['write'])
    // Far below the 60 s deadline: a hook that ignored the abort would spend it.
    expect(elapsed).toBeLessThan(10_000)
    expect(await waitForDead(pid)).toBe(true)
    expect(liveRunProcessPids()).not.toContain(pid)
  } finally {
    await handle.dispose()
  }
}, 30_000)
