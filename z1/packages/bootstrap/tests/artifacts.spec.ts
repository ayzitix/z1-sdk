import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ArtifactService } from '@z1/runtime'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { createRuntime, loadRuntimeConfig, type Runtime } from '../src/index.ts'

let root: string
const runtimes: Runtime[] = []

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'z1-bootstrap-artifacts-'))
})

afterAll(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  await rm(root, { recursive: true, force: true })
})

/** A runtime over one database file, exactly as the CLI builds it. */
async function makeRuntime(name: string): Promise<Runtime> {
  const runtime = await createRuntime(
    loadRuntimeConfig({
      cwd: root,
      env: {},
      overrides: {
        dbPath: join(root, `${name}.db`),
        graphsPath: join(root, 'graphs'),
        modulesPath: join(root, 'modules'),
        useMemory: true,
      },
    }),
  )
  runtimes.push(runtime)
  return runtime
}

/** One run's artifact service: the object every surface of that run sees. */
async function artifactsOf(runtime: Runtime, runId: string): Promise<ArtifactService> {
  const handle = await runtime.beginRun({ runId, approval: { request: async () => 'allowed-once' } })
  try {
    return handle.services.artifacts
  } finally {
    await handle.dispose()
  }
}

test('an artifact written by one process is readable by the next', async () => {
  const bytes = new TextEncoder().encode('a png would be longer, but the store does not care')
  const digest = createHash('sha256').update(bytes).digest('hex')

  // Process one: the CLI attaches an image, whose bytes become a digest.
  const first = await makeRuntime('runs')
  const before = await artifactsOf(first, 'run_a')
  await expect(before.put(bytes, 'image/png')).resolves.toBe(digest)
  await expect(before.get(digest)).resolves.toEqual(bytes)
  await first.close()

  // Process two: the same database file, a fresh runtime, nothing in memory.
  // A run here is what a reopened session's next turn gets, and a digest the
  // store cannot resolve is the bug this test exists for.
  const second = await makeRuntime('runs')
  const after = await artifactsOf(second, 'run_b')
  await expect(after.get(digest)).resolves.toEqual(bytes)
  // The bytes live in the journal, not in a per-run map: the row is there.
  expect(second.journal.getBlob(digest)?.mime).toBe('image/png')
})

test('content addressing is stable across a restart', async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const runtime = await makeRuntime('stable')
  const first = await artifactsOf(runtime, 'run_c')
  const digest = await first.put(bytes, 'image/png')

  const second = await artifactsOf(runtime, 'run_d')
  await expect(second.put(bytes, 'image/png')).resolves.toBe(digest)
})

test('an unknown digest is a named refusal, not an empty image', async () => {
  const runtime = await makeRuntime('missing')
  const artifacts = await artifactsOf(runtime, 'run_e')
  const hash = 'f'.repeat(64)
  await expect(artifacts.get(hash)).rejects.toThrow(`artifact not found: ${hash}`)
})

test('a per-run override still wins over the journal', async () => {
  const runtime = await makeRuntime('override')
  const own = new Map<string, Uint8Array>()
  const override: ArtifactService = {
    put: async (data) => {
      const digest = createHash('sha256').update(data).digest('hex')
      own.set(digest, data)
      return digest
    },
    get: async (hash) => {
      const bytes = own.get(hash)
      if (bytes === undefined) throw new Error(`not here: ${hash}`)
      return bytes
    },
  }
  const handle = await runtime.beginRun({
    runId: 'run_f',
    approval: { request: async () => 'allowed-once' },
    artifacts: override,
  })
  try {
    expect(handle.services.artifacts).toBe(override)
    const digest = await handle.services.artifacts.put(new Uint8Array([1]), 'image/png')
    expect(runtime.journal.getBlob(digest)).toBeUndefined()
  } finally {
    await handle.dispose()
  }
})
