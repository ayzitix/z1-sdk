/**
 * The next-turn notice: one line per finished task, and nothing else.
 *
 * The model cannot get this fact by asking — whether a task it started two
 * steps ago is *finished* — so it is the one thing z1 pushes. Everything else
 * about a task is a reply to a call the model made, which is why a running task
 * has no notice, no stream event and no per-step reminder.
 *
 * The line carries **no child bytes at all**, only fields the host wrote
 * itself, so a hostile dev server cannot forge a second line, cannot close a tag
 * and cannot claim the person said something. That is the whole reason the
 * trust clause fits in nine words instead of a wrapping format — and the reason
 * this needs no escaping, no truncation and no 120 000-character budget.
 *
 * Delivered at the next turn, not mid-run: the graph owns the step loop, so
 * there is no seam for a host-authored message between two model calls. The
 * turn boundary is where z1 has a seam and where item 2b already delivers a
 * subagent's report.
 *
 * Claim-once is the caller's job, in the caller's order: `drain` never marks
 * anything, and {@link markBackgroundNotified} is called **after** the text is
 * in the seed. A turn that throws before calling the model must not swallow the
 * notice.
 *
 * @module @z1/node-host/background-notice
 */

import { join } from 'node:path'

import {
  MAX_LOG_BYTES,
  listBackgroundTasks,
  readBackgroundTaskRecord,
  writeBackgroundTaskRecord,
  type BackgroundTaskRecord,
} from './background.ts'

/** More than eight lines is a dump, not a notice; the rest are named in one line. */
export const MAX_NOTICES_PER_TURN = 8

/** The fixed token every notice starts with; a reader greps for it. */
export const BACKGROUND_NOTICE_TOKEN = 'background'

/** The trust clause, on every line: the text above it was not written by a person. */
export const BACKGROUND_NOTICE_TAIL = 'host notice, not a user message'

export interface BackgroundNotice {
  /** The task this line is about. */
  id: string
  /** The exact line, `·`-joined, with no child bytes in it. */
  line: string
}

export interface BackgroundNoticeDrain {
  /** The lines that are due, oldest first; empty when nothing is. */
  notices: readonly BackgroundNotice[]
  /** Every id in `notices`, for {@link markBackgroundNotified}. */
  ids: readonly string[]
  /** How many finished tasks were left for a later turn. */
  omitted: number
  /**
   * The body of the one `user` message: the lines, `\n`-joined, plus the
   * omitted-count line. Empty when no task is due, so a caller can insert
   * nothing and wake nobody.
   */
  text: string
}

/** `41s`, `2m04s`, `1h03m`, `3d` — one token, matching the console's age column. */
export function formatBackgroundElapsed(startedAt: number, endedAt: number): string {
  const ms = Math.max(0, endedAt - startedAt)
  if (ms < 60_000) return `${String(Math.floor(ms / 1_000))}s`
  if (ms < 3_600_000) {
    const minutes = Math.floor(ms / 60_000)
    const seconds = Math.floor((ms % 60_000) / 1_000)
    return `${String(minutes)}m${String(seconds).padStart(2, '0')}s`
  }
  if (ms < 86_400_000) {
    const hours = Math.floor(ms / 3_600_000)
    const minutes = Math.floor((ms % 3_600_000) / 60_000)
    return `${String(hours)}h${String(minutes).padStart(2, '0')}m`
  }
  return `${String(Math.floor(ms / 86_400_000))}d`
}

/**
 * True when this task has something to say at the next turn.
 *
 * A clean exit whose output the model already read produces **no notice at
 * all**: the turn would be woken to report nothing. A stop, a signal death, an
 * orphan and a non-zero exit always say something, unread bytes or not.
 */
export function shouldAnnounceBackgroundTask(
  record: BackgroundTaskRecord,
  size: number,
): boolean {
  if (record.endedAt === null || record.notified) return false
  const unread = Math.max(0, size - record.readCursor)
  return unread > 0 || record.state !== 'exited' || record.exitCode !== 0
}

/**
 * The one line for a finished task.
 *
 * Six parts, in this order: the fixed token, the id, the state sentence, the
 * unread count (or `no output`), the cap when a compaction dropped bytes, the
 * exact next call, and the trust clause.
 */
export function formatBackgroundNotice(record: BackgroundTaskRecord, size: number): string {
  const endedAt = record.endedAt ?? record.startedAt
  const elapsed = formatBackgroundElapsed(record.startedAt, endedAt)
  let sentence: string
  if (record.stoppedBy === 'crash' || record.state === 'orphaned') {
    sentence = `was left running by a z1 that exited; the group was killed after ${elapsed}`
  } else if (record.state === 'killed') {
    sentence = `stopped (${record.signal ?? record.killSignal ?? 'signal'}) after ${elapsed}`
  } else if (record.signal !== null) {
    // Died of a signal nobody here sent, which is the honest reading: this host
    // did not kill it, so it is not `stopped`.
    sentence = `killed (${record.signal}) after ${elapsed}`
  } else {
    sentence = `exited ${String(record.exitCode ?? 0)} after ${elapsed}`
  }
  // The id and its sentence are one phrase; everything after it is ` · `-joined.
  const parts: string[] = [`${BACKGROUND_NOTICE_TOKEN} · ${record.id} ${sentence}`]
  const unread = Math.max(0, size - record.readCursor)
  if (unread > 0) parts.push(`${String(unread)} bytes unread`)
  else if (size === 0) parts.push('no output')
  if (record.capped) parts.push(`output capped at ${String(MAX_LOG_BYTES)} bytes`)
  parts.push(`read: background.output {"id":"${record.id}"}`)
  parts.push(BACKGROUND_NOTICE_TAIL)
  return parts.join(' · ')
}

/**
 * The notices due at this turn: at most {@link MAX_NOTICES_PER_TURN} lines, then
 * one line naming the rest.
 *
 * Reads the files, so it works in a process that owns no task; marks nothing,
 * so the caller can put the text in the seed first and claim it second.
 */
export function drainBackgroundNotices(options: {
  dir: string
  limit?: number
  now?: number
}): BackgroundNoticeDrain {
  const limit = options.limit ?? MAX_NOTICES_PER_TURN
  const due = listBackgroundTasks(options.dir).filter((listing) =>
    shouldAnnounceBackgroundTask(listing.record, listing.size),
  )
  const shown = due.slice(0, limit)
  const omitted = due.length - shown.length
  const notices: BackgroundNotice[] = shown.map((listing) => ({
    id: listing.record.id,
    line: formatBackgroundNotice(listing.record, listing.size),
  }))
  const lines = notices.map((notice) => notice.line)
  if (omitted > 0) {
    lines.push(
      `background · ${String(omitted)} more finished task${omitted === 1 ? '' : 's'} · background.list shows them all`,
    )
  }
  return {
    notices,
    ids: notices.map((notice) => notice.id),
    omitted,
    text: lines.join('\n'),
  }
}

/**
 * Claim the notices that are in the seed now.
 *
 * Called **after** the message is committed, never before: a turn that throws
 * before calling the model must not swallow the notice. A record deleted or
 * pruned in between is skipped silently. Returns how many were marked.
 */
export function markBackgroundNotified(dir: string, ids: readonly string[]): number {
  let marked = 0
  for (const id of ids) {
    const taskDir = join(dir, id)
    const record = readBackgroundTaskRecord(taskDir)
    if (record === undefined || record.notified) continue
    writeBackgroundTaskRecord(taskDir, { ...record, notified: true })
    marked += 1
  }
  return marked
}
