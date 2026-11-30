/**
 * Crash sweep: a background task whose owner died.
 *
 * A record left `running` by a host that ran neither `runtime.close()` nor its
 * `process.on('exit')` hook — a `SIGKILL`, a killed terminal, a native crash —
 * still names a live process group and a live `pgid`. Nothing will ever settle
 * it, and the child is an orphan nobody can reach, so the next z1 that starts
 * reaps it.
 *
 * The rule that makes the sweep safe is the one `z1-cli/reaper.ts` cannot make
 * from a timestamp: **the record names its owner** (`host.pid`). A record whose
 * owner is alive belongs to another live z1 and is left completely untouched;
 * only a record whose owner is gone is signalled. Without that check two z1
 * processes sharing one workspace would reap each other's live tasks.
 *
 * Deliberately a separate module and not a method: it must be callable by a
 * process that owns no tasks at all — the console answering `z1 bg list`, or a
 * startup that has not spawned a worker yet.
 *
 * @module @z1/node-host/background-reap
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import {
  BACKGROUND_RECORD_FILE,
  backgroundLogBytes,
  groupIsAlive,
  isTerminalBackgroundState,
  parseBackgroundTaskRecord,
  processIsAlive,
  signalBackgroundGroup,
  writeBackgroundTaskRecord,
  type BackgroundTaskRecord,
} from './background.ts'

const TASK_ID = /^bg_[0-9a-f]{8}$/
/** How long a SIGKILLed group gets to disappear before the record is written anyway. */
const DEFAULT_SETTLE_MS = 1_000

export interface ReapOrphanedTasksOptions {
  /** `<workspace>/.z1/bg`; a missing directory is not an error. */
  dir: string
  /** Clock for `endedAt`; injected by tests. */
  now?: number
  /** Liveness probe, so a test can model a dead or a live owner host. */
  alive?: (pid: number) => boolean
  /** Group liveness probe; Windows has no groups, so this is a pid probe there. */
  groupAlive?: (pgid: number) => boolean
  /** Where the one line per reaped task goes; stderr by default. */
  log?: (line: string) => void
  settleMs?: number
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Settle every record whose owning host is gone, and SIGKILL what it left.
 *
 * Idempotent: a second run finds terminal records and does nothing. An
 * unparseable record is skipped with **one** stderr line and left alone — a
 * crash mid-write must not cause a kill. Returns the ids it reaped, in the
 * order it read them.
 */
export async function reapOrphanedTasks(
  options: ReapOrphanedTasksOptions,
): Promise<readonly string[]> {
  const dir = options.dir
  const now = options.now ?? Date.now()
  const alive = options.alive ?? processIsAlive
  const groupAlive = options.groupAlive ?? groupIsAlive
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS
  const log =
    options.log ??
    ((line: string): void => {
      process.stderr.write(`${line}\n`)
    })

  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    // No task has ever run in this workspace.
    return []
  }

  const reaped: string[] = []
  for (const entry of entries.sort()) {
    if (!TASK_ID.test(entry)) continue
    const taskDir = join(dir, entry)
    let text: string
    try {
      text = readFileSync(join(taskDir, BACKGROUND_RECORD_FILE), 'utf8')
    } catch {
      continue
    }
    const record = parseBackgroundTaskRecord(text)
    if (record === undefined || record.id !== entry) {
      log(`bg · skipped ${entry}/${BACKGROUND_RECORD_FILE} (not a task record)`)
      continue
    }
    if (isTerminalBackgroundState(record.state)) continue
    // Another live z1 owns this one. Skipping is the whole safety property.
    if (record.host.pid > 0 && alive(record.host.pid)) continue

    const pid = record.pid
    const pgid = record.pgid ?? record.pid
    let signalled = false
    if (pgid !== null && groupAlive(pgid)) {
      // SIGKILL, never SIGTERM: nobody can read a graceful shutdown's output,
      // and a server that traps SIGTERM would simply survive.
      signalBackgroundGroup({ pid, pgid }, 'SIGKILL')
      signalled = true
      const deadline = Date.now() + settleMs
      while (groupAlive(pgid) && Date.now() < deadline) await delay(25)
    }

    writeBackgroundTaskRecord(taskDir, {
      ...record,
      state: 'orphaned',
      signal: signalled ? 'SIGKILL' : record.signal,
      endedAt: now,
      stoppedBy: 'crash',
      // A notice about a task that died with a previous process is noise, and
      // there is no turn left to deliver it to.
      notified: true,
      retainedBytes: backgroundLogBytes(dir, entry),
    })
    reaped.push(record.id)
    const pidNote = record.pid === null ? '' : `pid ${String(record.pid)}, `
    log(
      `· reaped background task ${record.id} (${pidNote}started ${new Date(record.startedAt).toISOString()})`,
    )
  }
  return reaped
}

/** The records the sweep would touch, without touching anything. Diagnostics. */
export function orphanCandidates(
  dir: string,
  options: { alive?: (pid: number) => boolean } = {},
): readonly BackgroundTaskRecord[] {
  const alive = options.alive ?? processIsAlive
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  const found: BackgroundTaskRecord[] = []
  for (const entry of entries) {
    if (!TASK_ID.test(entry)) continue
    let text: string
    try {
      text = readFileSync(join(dir, entry, BACKGROUND_RECORD_FILE), 'utf8')
    } catch {
      continue
    }
    const record = parseBackgroundTaskRecord(text)
    if (record === undefined) continue
    if (isTerminalBackgroundState(record.state)) continue
    if (record.host.pid > 0 && alive(record.host.pid)) continue
    found.push(record)
  }
  return found
}
