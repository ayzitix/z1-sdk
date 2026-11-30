/**
 * `close()` finishes what it starts.
 *
 * The runtime holds six things that outlive a run — module children, host
 * services, hook children, MCP servers, the LSP child and the journal — and a
 * straight sequence of `await dispose()` calls loses every one after the first
 * throw. A throw is not hypothetical: `BackgroundTasks.dispose()` rewrites
 * `task.json`, so a read-only `.z1` is enough, and the two things nobody else
 * reaps (the MCP servers and the checker) would then be left to the process
 * `exit` hook while the journal stayed open under them.
 *
 * `runTeardown` is the guard: each step is awaited on its own, the failure is
 * collected, and the caller's last step — the journal — runs regardless. The
 * first spec asserts that contract directly; the second runs it through the real
 * `Runtime.close()`, whose MCP supervisor is made to throw, and then asks the
 * journal whether it is closed.
 *
 * @module tests/close
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { createRuntime, loadRuntimeConfig } from '../src/index.ts'
import { runTeardown, type TeardownStep } from '../src/runtime.ts'

test('two throwing disposers do not stop the third, the journal closes last, and the failure is thrown', async () => {
  const called: string[] = []
  const steps: TeardownStep[] = [
    {
      name: 'mcp',
      dispose: () => {
        called.push('mcp')
        throw new Error('a pending request refused SIGTERM')
      },
    },
    {
      name: 'lsp',
      dispose: async () => {
        called.push('lsp')
        throw new Error('the checker child was already reaped')
      },
    },
    {
      name: 'host services',
      dispose: () => {
        called.push('host services')
      },
    },
    {
      name: 'journal',
      dispose: () => {
        called.push('journal')
      },
    },
  ]

  const failure = await runTeardown(steps).then(
    () => undefined,
    (error: unknown) => error,
  )

  expect(called).toEqual(['mcp', 'lsp', 'host services', 'journal'])
  expect(failure).toBeInstanceOf(Error)
  const error = failure as Error
  expect(error.message).toContain('2 teardown step(s) failed')
  expect(error.message).toContain('mcp: a pending request refused SIGTERM')
  expect(error.message).toContain('lsp: the checker child was already reaped')
  // The first failure is the cause, so a caller that logs one error logs that one.
  expect((error.cause as Error).message).toBe('a pending request refused SIGTERM')
})

test('a close where nothing throws resolves, and every step ran in order', async () => {
  const called: string[] = []
  await runTeardown([
    { name: 'hooks', dispose: () => void called.push('hooks') },
    { name: 'journal', dispose: () => void called.push('journal') },
  ])
  expect(called).toEqual(['hooks', 'journal'])
})

test('runtime.close() closes the journal even when an earlier step throws', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'z1-close-'))
  const runtime = await createRuntime(
    loadRuntimeConfig({
      cwd: workspace,
      env: {},
      overrides: {
        dbPath: join(workspace, 'runs.db'),
        graphsPath: join(workspace, 'graphs'),
        modulesPath: join(workspace, 'modules'),
        useMemory: false,
        useModules: false,
      },
    }),
  )
  // The step that used to take the rest down with it: a supervisor that cannot
  // finish its own sweep must not be the reason the journal stays open.
  runtime.mcp.dispose = async () => {
    throw new Error('mcp sweep refused')
  }

  const failure = await runtime.close().then(
    () => undefined,
    (error: unknown) => error,
  )
  rmSync(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })

  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain('mcp: mcp sweep refused')
  // Closed, and it says so rather than answering from a dead handle.
  expect(() => runtime.journal.getRun('run_missing')).toThrow(/is closed/)
})
