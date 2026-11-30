/**
 * The checkpoint layer through the composition a real run builds (§A.2, §A.3).
 *
 * `beginRun` composes lsp → installed tools → `env.keys` → MCP → skills →
 * `tool.create` → checkpoints → hooks, so a `write` passes five decorators that
 * answer names of their own before it reaches the tool. Each of those layers
 * must hand the inner declaration on untouched: `withCheckpoints` asks
 * `mutations` once, at the top of the chain, and a single decorator returning a
 * bare `{ list, call }` makes the whole feature inert — every call looks like one
 * that promised to change nothing, and `.z1/checkpoints/` is never created.
 *
 * The two tests are the pair that pins the order as well as the forwarding. An
 * allowed `write` must leave one entry whose blob holds the bytes from **before**
 * the call, which fails on a chain that dropped the declaration or captured
 * after dispatch. A `PreToolUse` deny must leave no store at all: the capture
 * would have copied bytes, written a manifest and bumped the index for a write
 * that never happened, so this half fails the moment checkpoints are composed
 * above hooks.
 *
 * A skill in the workspace is deliberate: at zero skills the run composes no
 * `skill.load`, and the chain under test would be one layer shorter.
 *
 * @module tests/checkpoint-wiring
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Json } from '@z1/node'
import type { ToolService } from '@z1/runtime'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { createRuntime, loadRuntimeConfig, type Runtime } from '../src/index.ts'

/** The bytes the checkpoint has to hold: the file as it was before the call. */
const SOURCE = 'export const value = 1\n'

const SKILL = [
  '---',
  'name: demo-skill',
  'description: The skill that keeps the skills layer in this chain.',
  '---',
  '# Demo',
  '',
  'The body a run would read.',
  '',
].join('\n')

let root: string
const runtimes: Runtime[] = []

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'z1-checkpoint-wiring-'))
})

afterAll(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

/**
 * A `write` that declares the path it changes, the way `z1-tools` does, and
 * records every name that reached it.
 */
function writeTool(workspace: string): ToolService & { readonly calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    list: async () => [],
    mutations: async (name: string, args: Json) => {
      if (name !== 'write') return []
      const path = String((args as Record<string, Json>)['path'] ?? '')
      return [{ path, op: 'write' as const }]
    },
    call: async (name: string, args: Json): Promise<Json> => {
      calls.push(name)
      const record = args as Record<string, Json>
      writeFileSync(
        join(workspace, String(record['path'] ?? '')),
        String(record['content'] ?? ''),
        'utf8',
      )
      return `wrote ${String(record['path'] ?? '')}`
    },
  }
}

interface Workspace {
  readonly workspace: string
  readonly hooksFile: string
}

/**
 * A workspace with one source file, one skill, and a hooks file whose
 * `PreToolUse` hook for `write` runs `script` unless it is `undefined`.
 *
 * The hooks file is named through `Z1_HOOKS_FILE`, so the load needs no trust
 * record, and the checkpoint key is pinned outside the workspace so a capture can
 * never write into the developer's `~/.z1`.
 */
function workspaceFor(label: string, script?: string): Workspace {
  const workspace = join(root, label)
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(join(workspace, 'src', 'a.ts'), SOURCE, 'utf8')
  mkdirSync(join(workspace, '.z1', 'skills', 'demo-skill'), { recursive: true })
  writeFileSync(join(workspace, '.z1', 'skills', 'demo-skill', 'SKILL.md'), SKILL, 'utf8')

  const hooksFile = join(workspace, 'hooks.json')
  const hooks =
    script === undefined
      ? { schemaVersion: 1, hooks: {} }
      : {
          schemaVersion: 1,
          hooks: {
            PreToolUse: [
              {
                matcher: 'write',
                hooks: [{ type: 'argv', command: process.execPath, args: [script] }],
              },
            ],
          },
        }
  writeFileSync(hooksFile, JSON.stringify(hooks), 'utf8')
  return { workspace, hooksFile }
}

/** The runtime a run of this workspace gets; every one is closed by `afterAll`. */
async function runtimeFor(hooked: Workspace): Promise<Runtime> {
  const runtime = await createRuntime(
    loadRuntimeConfig({
      cwd: hooked.workspace,
      env: {
        // A temporary home keeps the machine's own `~/.z1/skills` out of the
        // surface, so the chain this spec composes is the one it asserts.
        HOME: join(root, 'home', hooked.workspace.slice(root.length + 1)),
        Z1_HOOKS_FILE: hooked.hooksFile,
        Z1_CHECKPOINT_KEY: join(root, 'checkpoint.key'),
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

/**
 * A hook program that allows every call and leaves a marker.
 *
 * The marker is what makes "the hook layer was composed" assertable: a run whose
 * hooks file failed to load would otherwise pass every assertion below with one
 * decorator fewer.
 */
function allowScript(directory: string, marker: string): string {
  const path = join(directory, 'allow.mjs')
  writeFileSync(
    path,
    [
      "import { writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(marker)}, 'ran', 'utf8')`,
      '',
    ].join('\n'),
    'utf8',
  )
  return path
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

/** Every entry `index.json` names; empty when the store was never created. */
function indexEntries(workspace: string): readonly Record<string, unknown>[] {
  const index = join(workspace, '.z1', 'checkpoints', 'index.json')
  expect(existsSync(index)).toBe(true)
  const parsed = JSON.parse(readFileSync(index, 'utf8')) as { entries?: Record<string, unknown>[] }
  return parsed.entries ?? []
}

/** The manifest of checkpoint `n`, or a failure naming the directory it is not in. */
function manifestOf(workspace: string, session: string, n: number): Record<string, unknown> {
  const path = join(workspace, '.z1', 'checkpoints', session, String(n), 'manifest.json')
  expect(existsSync(path)).toBe(true)
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

/** The bytes a manifest's blob holds: the one thing a rewind can put back. */
function blobBytes(workspace: string, sha256: string): string {
  return readFileSync(
    join(workspace, '.z1', 'checkpoints', 'blobs', sha256.slice(0, 2), sha256),
    'utf8',
  )
}

test('an allowed write through the whole chain is checkpointed with the previous bytes', async () => {
  const marker = join(root, 'allow.marker')
  const script = allowScript(root, marker)
  const hooked = workspaceFor('allowed', script)
  const runtime = await runtimeFor(hooked)
  const tools = writeTool(hooked.workspace)
  const handle = await runtime.beginRun({
    runId: 'run_checkpointed',
    approval: { request: async () => 'allowed-once' },
    tools,
  })
  try {
    expect(await handle.services.tools.call('write', { path: 'src/a.ts', content: 'changed\n' })).toBe(
      'wrote src/a.ts',
    )
    expect(tools.calls).toEqual(['write'])

    // The hook ran and allowed the call: six decorators stood between the store
    // and the tool, and each of them answered `mutations` by passing it on.
    expect(existsSync(marker)).toBe(true)

    const entries = indexEntries(hooked.workspace)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      kind: 'checkpoint',
      n: 1,
      session: 'local',
      runId: 'run_checkpointed',
      tool: 'write',
      state: 'committed',
      files: 1,
      paths: ['src/a.ts'],
      skipped: 0,
      notes: [],
    })

    const manifest = manifestOf(hooked.workspace, 'local', 1)
    const files = manifest['files'] as Array<Record<string, unknown>>
    expect(files).toHaveLength(1)
    const blob = String(files[0]?.['blob'] ?? '')
    expect(blob).not.toBe('')
    // The bytes before the call, not the ones it wrote: a capture taken after
    // dispatch would hold `changed\n` here and restore the wrong file.
    expect(blobBytes(hooked.workspace, blob)).toBe(SOURCE)
    expect(readFileSync(join(hooked.workspace, 'src', 'a.ts'), 'utf8')).toBe('changed\n')
  } finally {
    await handle.dispose()
  }
})

test('a PreToolUse deny leaves no checkpoint entry and no store', async () => {
  const probe = join(root, 'deny')
  mkdirSync(probe, { recursive: true })
  const hooked = workspaceFor('denied', denyScript(probe))
  const runtime = await runtimeFor(hooked)
  const tools = writeTool(hooked.workspace)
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
    // Nothing reached the tool, so nothing may have reached the store either:
    // the store creates its root on the first capture and never before.
    expect(tools.calls).toEqual([])
    expect(existsSync(join(hooked.workspace, '.z1', 'checkpoints'))).toBe(false)
  } finally {
    await handle.dispose()
  }
})
