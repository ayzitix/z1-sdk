/**
 * The notice's caller: a turn's first model request carries the line, once.
 *
 * `@z1/node-host` proves the line, the eight-line cap and the claim-once order
 * on its own; what it cannot prove is that anything ever *reads* them. That is
 * what these tests are for — a run that begins after a task finished delivers
 * the line to the model, a second run does not, and a task that is still running
 * says nothing at all.
 *
 * The two halves are tested where they are decided: the seam
 * ({@link takeBackgroundNotices}) against records written by hand, so the claim
 * order is asserted without a process; and the run (`beginRun`) against a real
 * child, because "a finished task" has to be one.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { graphDigest } from '@z1/graph'
import type { ChatRequest, ChatResult, ModelHandle } from '@z1/node'
import {
  BACKGROUND_NOTICE_TAIL,
  BACKGROUND_SCHEMA_VERSION,
  BackgroundTasks,
  backgroundTaskDir,
  backgroundTasksDir,
  readBackgroundTaskRecord,
  writeBackgroundTaskRecord,
  type BackgroundTaskRecord,
} from '@z1/node-host'
import { runGraph, type ApprovalService, type LlmService } from '@z1/runtime'
import { afterAll, expect, test, vi } from 'vitest'

// Every case here spawns a real child; on a loaded Windows box the 5 s default
// turns an honest pass into a flake.
vi.setConfig({ testTimeout: 30_000 })

import { createRuntime, loadRuntimeConfig, takeBackgroundNotices, type Runtime } from '../src/index.ts'

const MODEL: ModelHandle = { provider: 'mock', model: 'mock-1' }

const ANSWER: ChatResult = {
  message: { role: 'assistant', content: 'nothing else to do' },
  toolCalls: [],
  stopReason: 'stop',
}

const approval: ApprovalService = { request: async () => 'allowed-once' }

const workspaces: string[] = []
const runtimes: Runtime[] = []

afterAll(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const workspace of workspaces.splice(0)) {
    await rm(workspace, { recursive: true, force: true })
  }
})

async function makeRuntime(): Promise<Runtime> {
  const workspace = await mkdtemp(join(tmpdir(), 'z1-notice-'))
  workspaces.push(workspace)
  const runtime = await createRuntime(
    loadRuntimeConfig({
      cwd: workspace,
      env: {},
      overrides: {
        dbPath: join(workspace, 'runs.db'),
        modulesPath: join(workspace, 'modules'),
      },
    }),
  )
  runtimes.push(runtime)
  return runtime
}

/** One turn, exactly as the CLI runs one: a run record, a handle, a graph. */
async function turn(runtime: Runtime): Promise<readonly ChatRequest[]> {
  const requests: ChatRequest[] = []
  const llm: LlmService = {
    chat: async (request) => {
      requests.push(request)
      return ANSWER
    },
  }
  const graph = runtime.templates.build('agent.loop', { model: MODEL })
  const runId = `run_${randomUUID()}`
  const now = Date.now()
  runtime.journal.createRun({
    runId,
    graphId: graph.id,
    graphDigest: graphDigest(graph),
    status: 'running',
    createdAt: now,
    updatedAt: now,
  })
  const handle = await runtime.beginRun({ runId, approval, llm })
  try {
    const result = await runGraph({
      graph,
      registry: handle.registry,
      services: handle.services,
      input: 'hello',
      journal: runtime.journal,
      runId,
    })
    expect(result.status).toBe('completed')
  } finally {
    await handle.dispose()
  }
  return requests
}

/** Every message every request of a turn carried. */
function messages(requests: readonly ChatRequest[]): readonly string[] {
  return requests.flatMap((request) => request.messages.map((message) => message.content))
}

async function waitForEnd(dir: string, id: string): Promise<void> {
  const deadline = Date.now() + 20_000
  for (;;) {
    const record = readBackgroundTaskRecord(backgroundTaskDir(dir, id))
    if (record !== undefined && record.endedAt !== null) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${id} to end`)
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })
  }
}

test('a finished task reaches the next turn, and only the next turn', async () => {
  const runtime = await makeRuntime()
  const dir = backgroundTasksDir(runtime.config.cwd)
  const tasks = new BackgroundTasks({ dir })
  try {
    const started = await tasks.start({
      command: process.execPath,
      args: ['-e', "process.stdout.write('built 7 files')"],
    })
    await waitForEnd(dir, started.id)

    const first = await turn(runtime)
    const note = messages(first)[0] ?? ''
    // The line rides in a message of its own, in front of the graph's own
    // messages, and it is the documented line — nothing else.
    expect(first[0]?.messages[0]?.role).toBe('system')
    expect(note).toContain(`background · ${started.id} exited 0 after `)
    expect(note).toContain('13 bytes unread')
    expect(note).toContain(`read: background.output {"id":"${started.id}"}`)
    expect(note.endsWith(BACKGROUND_NOTICE_TAIL)).toBe(true)
    expect(note.split('\n')).toHaveLength(1)

    // The claim was written, so the second turn has nothing to say.
    const claimed = readBackgroundTaskRecord(backgroundTaskDir(dir, started.id))
    expect(claimed?.notified).toBe(true)

    const second = await turn(runtime)
    expect(messages(second).filter((content) => content.includes('background · '))).toEqual([])
  } finally {
    await tasks.dispose(0)
  }
})

test('a task still running produces nothing', async () => {
  const runtime = await makeRuntime()
  const dir = backgroundTasksDir(runtime.config.cwd)
  const tasks = new BackgroundTasks({ dir })
  try {
    const started = await tasks.start({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 30000)'],
    })

    const requests = await turn(runtime)
    expect(messages(requests).filter((content) => content.includes('background · '))).toEqual([])
    expect(messages(requests).every((content) => !content.includes(BACKGROUND_NOTICE_TAIL))).toBe(true)
    expect(readBackgroundTaskRecord(backgroundTaskDir(dir, started.id))?.notified).toBe(false)

    await tasks.stop({ id: started.id })
  } finally {
    await tasks.dispose(0)
  }
})

let nextPid = 1_000
/** Each record starts 5 s later than the one before it, so the oldest is announced first. */
let nextStartedAt = Date.now() - 120_000

/** A finished record on disk, with an `out.log` of `bytes` 'x's. */
async function finishedRecord(dir: string, bytes: number): Promise<BackgroundTaskRecord> {
  const pid = nextPid++
  const id = `bg_${String(pid).padStart(8, '0')}`
  const taskDir = backgroundTaskDir(dir, id)
  const startedAt = nextStartedAt
  nextStartedAt += 5_000
  await mkdir(taskDir, { recursive: true })
  await writeFile(join(taskDir, 'out.log'), 'x'.repeat(bytes))
  return writeBackgroundTaskRecord(taskDir, {
    schemaVersion: BACKGROUND_SCHEMA_VERSION,
    id,
    state: 'exited',
    command: 'node',
    args: ['scripts/build.mjs'],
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
  })
}

test('the seam hands the note over before it claims it', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'z1-notice-seam-'))
  workspaces.push(workspace)
  const dir = backgroundTasksDir(workspace)
  const first = await finishedRecord(dir, 1_842)
  const second = await finishedRecord(dir, 7)

  const delivered: string[] = []
  const note = await takeBackgroundNotices({
    workspace,
    deliver: (text) => {
      delivered.push(text.text)
      // The records are still unclaimed at hand-over time: a turn that throws
      // before the model reads the line must keep the notice.
      expect(readBackgroundTaskRecord(backgroundTaskDir(dir, first.id))?.notified).toBe(false)
    },
  })

  expect(note.ids).toEqual([first.id, second.id])
  expect(delivered).toEqual([note.text])
  expect(note.text.split('\n')[0]).toContain(`background · ${first.id} exited 0 after 41s`)
  expect(readBackgroundTaskRecord(backgroundTaskDir(dir, first.id))?.notified).toBe(true)
  expect(readBackgroundTaskRecord(backgroundTaskDir(dir, second.id))?.notified).toBe(true)

  // Claimed once: a second turn is handed nothing and wakes nobody.
  const again = await takeBackgroundNotices({
    workspace,
    deliver: () => {
      throw new Error('a claimed notice must not be delivered again')
    },
  })
  expect(again.text).toBe('')
  expect(again.ids).toEqual([])
})

test('a delivery that throws leaves the notice unclaimed for the next turn', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'z1-notice-throw-'))
  workspaces.push(workspace)
  const dir = backgroundTasksDir(workspace)
  const record = await finishedRecord(dir, 10)

  await expect(
    takeBackgroundNotices({
      workspace,
      deliver: () => {
        throw new Error('the turn failed before the model saw it')
      },
    }),
  ).rejects.toThrow(/the turn failed before the model saw it/)
  expect(readBackgroundTaskRecord(backgroundTaskDir(dir, record.id))?.notified).toBe(false)

  // The next turn gets it, because nothing was claimed by the failure.
  const delivered: string[] = []
  await takeBackgroundNotices({
    workspace,
    deliver: (note) => {
      delivered.push(note.text)
    },
  })
  expect(delivered).toHaveLength(1)
  expect(readBackgroundTaskRecord(backgroundTaskDir(dir, record.id))?.notified).toBe(true)
})
