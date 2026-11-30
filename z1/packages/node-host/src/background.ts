/**
 * Background tasks: a command that does not exit, kept as files under `.z1/bg`.
 *
 * `process.run` is request/response — it waits, kills on timeout and returns
 * only at the end — which is right for a build and wrong for a dev server. A
 * task is the opposite shape: start now, keep the child, read what it printed
 * later. The host owns the child because a worker cannot spawn one, and the
 * host owns the *files* because nothing else can see the bytes.
 *
 * The stream lives in `.z1/bg/<id>/out.log`, one file, stdout and stderr
 * interleaved in arrival order exactly as a terminal would show them. The
 * cursor is **bytes**, absolute over the whole stream, monotonic: a read is one
 * `pread` at `cursor - droppedBytes` and never a decode of the whole log. A
 * character cursor cannot be mapped to a file offset without decoding from the
 * beginning, so every read of a 4 MiB log would decode 4 MiB to serve 64 KiB.
 *
 * `out.log` never exceeds {@link MAX_LOG_BYTES}. When an append would pass it,
 * the host keeps the most recent {@link KEEP_LOG_BYTES} in a new file, renames
 * it over `out.log` and only then writes the record that names the drop. A
 * crash in that window leaves a record that still counts bytes the file has
 * already lost; a reader reconciles the two by the file's own size, so the
 * cursor map is identical on both sides of the rename and the worst outcome is
 * one extra `truncated` read. The record-first order would instead claim bytes
 * are gone that are still in the file, which shifts every cursor for good.
 * Keeping the tail (not the head) is what makes the latest output — the request
 * that just failed, the port it just bound, a build's error — always readable.
 *
 * `.z1/bg` as a whole is bounded by {@link MAX_TOTAL_LOG_BYTES}. The store
 * enforces it where bytes are appended and when it loads records, deleting the
 * oldest finished tasks whole: a record is never shortened below its own cap
 * to fit a budget, because a log cut without a `droppedBytes` count would lie
 * about what it holds.
 *
 * The record (`task.json`) is the crash story: `host.pid` says which z1 owns
 * the child, so a later process can tell a live task from an orphan without a
 * timestamp guess. `out.log` is always valid UTF-8: a chunk that is NUL-bearing
 * or mostly invalid becomes a `<binary N bytes>` marker, never replacement
 * characters, which is what lets the reader trust its boundaries.
 *
 * Nothing outside this process writes the stream, and no read ever writes it:
 * the console and the next-turn notice read the same two files straight off
 * disk, so there are two independent readers and exactly one writer.
 *
 * @module @z1/node-host/background
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { baseProcessEnv, incompleteUtf8Tail } from './process-run.ts'
import type {
  BackgroundTaskReadRequest,
  BackgroundTaskSnapshot,
  BackgroundTaskStartRequest,
  BackgroundTaskStatus,
} from './protocol.ts'

/** Directory under the workspace that holds one folder per task. */
export const BACKGROUND_DIR_NAME = '.z1'
export const BACKGROUND_DIR_LEAF = 'bg'

/** Record and stream file names; the console reads the same two. */
export const BACKGROUND_RECORD_FILE = 'task.json'
export const BACKGROUND_LOG_FILE = 'out.log'
export const BACKGROUND_SCHEMA_VERSION = 1

/**
 * The session store's own rule, one directory up: a dev server prints cookies,
 * tokens and connection strings, so a log is uncommittable by default.
 * `@z1/session/paths` writes the same bytes for the same reason.
 */
export const BACKGROUND_GITIGNORE = '*\n!.gitignore\n'

/** A model looping on `background.start` must hit a wall that names the way out. */
export const MAX_TASKS = 16
/** Bytes returned by one read unless the caller asks for less. */
export const MAX_OUTPUT_CHUNK = 65_536
/** 16x the default: a whole small build log, small enough for one reply. */
export const MAX_OUTPUT_LIMIT = 1_048_576
/** The hard ceiling of `out.log` on disk. */
export const MAX_LOG_BYTES = 8 * 1024 * 1024
/** What a compaction keeps, so the newest 4 MiB are always readable. */
export const KEEP_LOG_BYTES = 4 * 1024 * 1024
/**
 * The budget for every `out.log` under one `.z1/bg`.
 *
 * {@link KEEP_FINISHED_TASKS} × {@link MAX_LOG_BYTES} is a 400 MiB workspace,
 * and a workspace that ran that many chatty tasks kept all of it until the next
 * `background.start`. Eight full logs is a ceiling a person can reason about
 * while still holding the output of a day's tasks.
 */
export const MAX_TOTAL_LOG_BYTES = 64 * 1024 * 1024
/** How long a stopped task has before SIGKILL. */
export const KILL_GRACE_MS = 2_000
/** How long `background.start` waits for a command that cannot start. */
export const SHORT_EXIT_GRACE_MS = 200
/** How long `background.stop` waits for the fact before choosing its words. */
export const STOP_WAIT_MS = 400
/** Finished tasks kept on disk, and for how long. */
export const KEEP_FINISHED_TASKS = 50
export const KEEP_DAYS = 7

const MAX_APPEND_BYTES = 64 * 1024
const MAX_ARGV_BYTES = 8 * 1024
const EXIT_DRAIN_GRACE_MS = 1_000
const POST_KILL_SETTLE_MS = 100
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const TASK_ID = /^bg_[0-9a-f]{8}$/

/** The signals a caller may send; the host enforces the same five. */
export const BACKGROUND_SIGNALS: readonly NodeJS.Signals[] = [
  'SIGTERM',
  'SIGKILL',
  'SIGINT',
  'SIGHUP',
  'SIGQUIT',
]

/** Every state a record can hold; `orphaned` is written by the crash sweep only. */
export const BACKGROUND_STATES: readonly BackgroundTaskStatus[] = [
  'running',
  'stopping',
  'exited',
  'killed',
  'orphaned',
]

/** True for a state no transition leaves again. */
export function isTerminalBackgroundState(state: BackgroundTaskStatus): boolean {
  return state === 'exited' || state === 'killed' || state === 'orphaned'
}

/** The `task.json` document. Field-by-field meaning is in the item-6 brief, §B.2. */
export interface BackgroundTaskRecord {
  schemaVersion: number
  id: string
  state: BackgroundTaskStatus
  command: string
  args: string[]
  /** Canonical directory the child was spawned in. */
  cwd: string
  /** `"."` at the workspace root, a relative path inside it, absolute outside. */
  cwdLabel: string
  pid: number | null
  /** Equals `pid` on POSIX (`detached: true`); null on Windows, which has no groups. */
  pgid: number | null
  host: { pid: number; startedAt: number; workspace: string }
  /** Ambient owner of the call that started it: the run id, or `service-call:N`. */
  runId: string
  startedAt: number
  endedAt: number | null
  exitCode: number | null
  signal: string | null
  /** Last signal this host sent; non-null is what makes a death a `killed`. */
  killSignal: string | null
  stoppedBy: 'model' | 'console' | 'run-end' | 'crash' | null
  /** Bytes removed from the head of the stream by a compaction. */
  droppedBytes: number
  /**
   * Bytes `out.log` held when this record was written. A shorter file is read
   * as "the head went away": the difference moves `droppedBytes` forward, which
   * is what makes a compaction that died before writing its record harmless.
   */
  retainedBytes: number
  capped: boolean
  binaryChunks: number
  /** How far `background.output` has read, in bytes. */
  readCursor: number
  notified: boolean
  revision: number
}

/** One task as a reader that owns no child sees it, with its size from disk. */
export interface BackgroundTaskListing {
  record: BackgroundTaskRecord
  /**
   * The drop resolved against `out.log`, plus the file's size: the absolute end
   * of the stream, which is the same number on both sides of a compaction.
   */
  size: number
  logPath: string
  taskDir: string
}

/** A refusal the tool turns into an `E_*` line; the message carries the code. */
export class BackgroundTaskError extends Error {
  readonly code: string

  constructor(code: string, detail: string) {
    super(`${code} ${detail}`)
    this.name = 'BackgroundTaskError'
    this.code = code
  }
}

export interface BackgroundTasksOptions {
  /** `.z1/bg` for the workspace this host serves. */
  dir: string
  /** Clock, injectable so a test can age a record without waiting. */
  now?: () => number
  /** Host pid stamped into every record; `process.pid` in production. */
  hostPid?: number
  maxTasks?: number
  maxLogBytes?: number
  keepLogBytes?: number
  /** Bytes of log one workspace may hold; {@link MAX_TOTAL_LOG_BYTES}. */
  maxTotalLogBytes?: number
  /**
   * How long `start` waits for a command that cannot live; {@link
   * SHORT_EXIT_GRACE_MS} in production. Injected by tests that assert the
   * early-exit reply, so a loaded machine cannot turn it into a flake.
   */
  shortExitGraceMs?: number
}

interface TaskState {
  readonly taskDir: string
  file: BackgroundTaskRecord
  child: ChildProcess | undefined
  /**
   * Bytes this process has appended to `out.log`, tracked so an append can
   * decide to compact without a `stat` per chunk. A read always stats.
   */
  fileBytes: number
  decoders: { stdout: StringDecoder; stderr: StringDecoder } | undefined
  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined
  spawnError: (Error & { code?: string }) | undefined
  killTimer: NodeJS.Timeout | undefined
  drainTimer: NodeJS.Timeout | undefined
  exited: Promise<void> | undefined
  settle: (() => void) | undefined
}

/** `.z1/bg` for a workspace. */
export function backgroundTasksDir(workspace: string): string {
  return join(workspace, BACKGROUND_DIR_NAME, BACKGROUND_DIR_LEAF)
}

/** Where one task's record and log live. */
export function backgroundTaskDir(dir: string, id: string): string {
  return join(dir, id)
}

/** Bytes currently in a task's `out.log`; 0 when it is missing. */
export function backgroundLogBytes(dir: string, id: string): number {
  try {
    return statSync(join(dir, id, BACKGROUND_LOG_FILE)).size
  } catch {
    return 0
  }
}

/**
 * Parse one `task.json`, tolerating a record written by an older revision.
 *
 * A crash mid-write must not cause a kill, so an unparseable or implausible
 * document returns `undefined` and the caller skips it with one line.
 */
export function parseBackgroundTaskRecord(text: string): BackgroundTaskRecord | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const raw = parsed as Record<string, unknown>
  const id = raw['id']
  const state = raw['state']
  if (raw['schemaVersion'] !== BACKGROUND_SCHEMA_VERSION) return undefined
  if (typeof id !== 'string' || !TASK_ID.test(id)) return undefined
  if (typeof state !== 'string' || !BACKGROUND_STATES.includes(state as BackgroundTaskStatus)) {
    return undefined
  }
  const host = typeof raw['host'] === 'object' && raw['host'] !== null ? (raw['host'] as Record<string, unknown>) : {}
  const args = raw['args']
  const stoppedBy = raw['stoppedBy']
  return {
    schemaVersion: BACKGROUND_SCHEMA_VERSION,
    id,
    state: state as BackgroundTaskStatus,
    command: typeof raw['command'] === 'string' ? raw['command'] : '',
    args: Array.isArray(args) ? args.filter((entry): entry is string => typeof entry === 'string') : [],
    cwd: typeof raw['cwd'] === 'string' ? raw['cwd'] : '',
    cwdLabel: typeof raw['cwdLabel'] === 'string' ? raw['cwdLabel'] : '.',
    pid: asIntegerOrNull(raw['pid']),
    pgid: asIntegerOrNull(raw['pgid']),
    host: {
      pid: asIntegerOrNull(host['pid']) ?? 0,
      startedAt: asNumber(host['startedAt']),
      workspace: typeof host['workspace'] === 'string' ? host['workspace'] : '',
    },
    runId: typeof raw['runId'] === 'string' ? raw['runId'] : '',
    startedAt: asNumber(raw['startedAt']),
    endedAt: asIntegerOrNull(raw['endedAt']),
    exitCode: asIntegerOrNull(raw['exitCode']),
    signal: typeof raw['signal'] === 'string' ? raw['signal'] : null,
    killSignal: typeof raw['killSignal'] === 'string' ? raw['killSignal'] : null,
    stoppedBy:
      stoppedBy === 'model' || stoppedBy === 'console' || stoppedBy === 'run-end' || stoppedBy === 'crash'
        ? stoppedBy
        : null,
    droppedBytes: asNumber(raw['droppedBytes']),
    retainedBytes: asNumber(raw['retainedBytes']),
    capped: raw['capped'] === true,
    binaryChunks: asNumber(raw['binaryChunks']),
    readCursor: asNumber(raw['readCursor']),
    notified: raw['notified'] === true,
    revision: asNumber(raw['revision']),
  }
}

/**
 * Write a record atomically: `task.json.tmp` then rename.
 *
 * A reader never sees a half-written record, a crash between writes leaves the
 * previous revision, and the revision moves by exactly one per write so a
 * console row number can be bound to the listing it was printed at.
 */
export function writeBackgroundTaskRecord(
  taskDir: string,
  record: BackgroundTaskRecord,
): BackgroundTaskRecord {
  const next: BackgroundTaskRecord = { ...record, revision: record.revision + 1 }
  const path = join(taskDir, BACKGROUND_RECORD_FILE)
  const temp = `${path}.tmp`
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
  return next
}

/** Read one record, or `undefined` when it is missing or not a record. */
export function readBackgroundTaskRecord(taskDir: string): BackgroundTaskRecord | undefined {
  try {
    return parseBackgroundTaskRecord(readFileSync(join(taskDir, BACKGROUND_RECORD_FILE), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Where the retained window begins, given the record and the file on disk.
 *
 * A compaction renames the shorter file into place and writes the record that
 * names the drop second, so a crash between the two leaves a record whose
 * `retainedBytes` is longer than `out.log`. The bytes missing from the head are
 * exactly the ones the compaction was about to declare, so they belong in
 * `droppedBytes` and nowhere else: `droppedBytes + fileBytes` is then the same
 * number before the rename and after it, and no cursor maps to a byte other
 * than the one it names.
 *
 * Only a *present* file is read this way. `out.log` is renamed over and never
 * removed, so an absent file is not this window — there is nothing to map, and
 * the bytes are reported as missing instead of silently moved into the drop.
 */
function reconcileDroppedBytes(
  record: BackgroundTaskRecord,
  fileBytes: number,
  present: boolean,
): { droppedBytes: number; missingBytes: number } {
  const claimed = Math.max(0, record.retainedBytes)
  const missingBytes = Math.max(0, claimed - fileBytes)
  if (!present || missingBytes === 0) {
    return { droppedBytes: record.droppedBytes, missingBytes }
  }
  return { droppedBytes: record.droppedBytes + missingBytes, missingBytes }
}

/**
 * Every task under `dir`, oldest first, with `size` resolved from `out.log`.
 *
 * The console and the next-turn notice read the same files this class writes,
 * with no run in flight: one writer, two independent readers, one format. Each
 * listing resolves its own drop the way a read does, so a store that died
 * mid-compaction is still measured as the stream it was.
 */
export function listBackgroundTasks(dir: string): readonly BackgroundTaskListing[] {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  const listings: BackgroundTaskListing[] = []
  for (const entry of entries) {
    if (!TASK_ID.test(entry)) continue
    const taskDir = join(dir, entry)
    const record = readBackgroundTaskRecord(taskDir)
    if (record === undefined || record.id !== entry) continue
    const logPath = join(taskDir, BACKGROUND_LOG_FILE)
    const fileBytes = backgroundLogBytes(dir, entry)
    const { droppedBytes } = reconcileDroppedBytes(record, fileBytes, existsSync(logPath))
    listings.push({
      record,
      size: droppedBytes + fileBytes,
      logPath,
      taskDir,
    })
  }
  return listings.sort((left, right) => left.record.startedAt - right.record.startedAt)
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asIntegerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

function isSignal(value: unknown): value is NodeJS.Signals {
  return typeof value === 'string' && (BACKGROUND_SIGNALS as readonly string[]).includes(value)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** True when `pid` is a live process (signal 0 probe; EPERM means it exists). */
export function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'EPERM'
  }
}

/** True when a process *group* is still there; Windows has no groups. */
export function groupIsAlive(pgid: number): boolean {
  if (process.platform === 'win32') return processIsAlive(pgid)
  if (!Number.isInteger(pgid) || pgid <= 0) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'EPERM'
  }
}

/**
 * `taskkill /PID <pid> /T /F`: the only equivalent of a group signal on
 * Windows. `/T` kills the tree (a dev server's own children), `/F` is the one
 * signal a console-less `detached` child honours — `process-run.ts` learned
 * that a plain SIGTERM there is swallowed.
 */
function taskkillTree(pid: number): void {
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
  } catch {
    // The tree may be gone, or taskkill may be unavailable; the probe decides.
  }
}

/** What a kill needs to know about a task, live or read back from disk. */
export interface BackgroundGroupTarget {
  pid: number | null
  pgid: number | null
  child?: ChildProcess | undefined
}

/**
 * Signal a task's whole process group, falling back to the child alone.
 *
 * `detached: true` makes the child a group leader, so `-pgid` reaches
 * grandchildren too — which is the entire reason a stop can be trusted. On
 * Windows the tree is killed with `taskkill /T /F` instead, because
 * `process.kill(-pid)` throws `ESRCH` there and a swallowed SIGTERM would read
 * as "already gone".
 */
export function signalBackgroundGroup(
  target: BackgroundGroupTarget,
  signal: NodeJS.Signals,
): void {
  const pid = target.pid
  if (pid === null) return
  if (process.platform === 'win32') {
    taskkillTree(pid)
    return
  }
  const pgid = target.pgid ?? pid
  try {
    process.kill(-pgid, signal)
  } catch {
    // No group (already reaped) or no negative-pid support: try the child.
  }
  if (target.child !== undefined) {
    try {
      target.child.kill(signal)
    } catch {
      // Already gone.
    }
    return
  }
  try {
    process.kill(pid, signal)
  } catch {
    // Already gone.
  }
}

/**
 * Decode one pipe chunk, or report it as a binary marker.
 *
 * `StringDecoder` keeps a torn multi-byte sequence for the next chunk, so a
 * 4-byte emoji split across two `data` events is still one character. A chunk
 * that is NUL-bearing or carries an invalid sequence becomes
 * `<binary N bytes>`: the raw bytes never enter the log, which is what keeps
 * `out.log` valid UTF-8 and the reader's boundaries trustworthy.
 *
 * The invalid-UTF-8 test is one replacement character per eight characters of
 * text, not five per chunk: a pipe can split a five-byte binary marker into a
 * three-byte and a two-byte chunk, and a floor of five would then leak three
 * U+FFFD into the log for the reader to puzzle over.
 */
function decodeChunk(decoder: StringDecoder, chunk: Buffer): { text: string; binary: boolean } {
  if (chunk.includes(0)) {
    decoder.end()
    return { text: `<binary ${String(chunk.length)} bytes>`, binary: true }
  }
  const text = decoder.write(chunk)
  if (text.length === 0) return { text: '', binary: false }
  let bad = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 0xfffd) bad += 1
  }
  if (bad > 0 && bad * 8 > text.length) {
    return { text: `<binary ${String(chunk.length)} bytes>`, binary: true }
  }
  return { text, binary: false }
}

/** Byte length of the UTF-8 sequence a lead byte announces. */
function sequenceLength(lead: number | undefined): number {
  if (lead === undefined) return 1
  if (lead >= 0xf0) return 4
  if (lead >= 0xe0) return 3
  if (lead >= 0xc0) return 2
  return 1
}

/** Byte length of one code point encoded as UTF-8. */
function utf8Length(code: number): number {
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  if (code < 0x10000) return 3
  return 4
}

function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80
}

/** `"."`, a workspace-relative path, or the absolute path when it is outside. */
function cwdLabelOf(cwd: string, workspace: string): string {
  if (cwd === '' || cwd === workspace) return '.'
  const rel = relative(workspace, cwd)
  if (rel.length === 0) return '.'
  if (!rel.startsWith('..') && !isAbsolute(rel)) return rel
  return cwd
}

/**
 * Live task groups, for the `process.on('exit')` reaper.
 *
 * Module-level on purpose: one process may host several workers (one per
 * module), and a host that dies without closing — `SIGKILL`, a killed terminal,
 * an unhandled rejection — must not leave any of their children behind. This is
 * the registry the old in-memory task table never had, which is why a SIGKILL
 * of `z1` used to leak every dev server it had started.
 */
const liveBackgroundGroups = new Set<number>()

/** Pids currently registered as live task groups. Diagnostics and tests only. */
export function liveBackgroundGroupPids(): readonly number[] {
  return [...liveBackgroundGroups]
}

/** Drop a pid from the exit-hook registry; call it once a task has ended. */
export function unregisterBackgroundGroup(pid: number): void {
  liveBackgroundGroups.delete(pid)
}

/**
 * SIGKILL every registered group, synchronously, and return the pids.
 *
 * An `exit` listener cannot await anything, so this is the whole hook: no
 * record is written (the disk may be gone), no grace is waited. Idempotent —
 * the registry is cleared up front, so a second call cannot signal twice.
 */
export function killBackgroundGroups(signal: NodeJS.Signals = 'SIGKILL'): readonly number[] {
  const pids = [...liveBackgroundGroups]
  liveBackgroundGroups.clear()
  for (const pid of pids) {
    if (process.platform === 'win32') {
      taskkillTree(pid)
      continue
    }
    try {
      process.kill(-pid, signal)
      continue
    } catch {
      // No group: fall through to the pid itself.
    }
    try {
      process.kill(pid, signal)
    } catch {
      // Already gone.
    }
  }
  return pids
}

let backgroundExitHookInstalled = false

/**
 * Install the one-time `process.on('exit')` reaper for task groups.
 *
 * `runtime.close()` reaches {@link BackgroundTasks.dispose}, but a host that
 * ends without closing never gets there, and an `exit` listener cannot await.
 * Installing it from the `BackgroundTasks` constructor means it exists whenever
 * a task could: one listener per process however many workers spawn, and
 * idempotent so repeated construction adds none.
 */
export function installBackgroundExitReaper(): void {
  if (backgroundExitHookInstalled) return
  backgroundExitHookInstalled = true
  process.on('exit', () => {
    killBackgroundGroups('SIGKILL')
  })
}

/** True when a task group reaper has been installed in this process. */
export function backgroundExitReaperInstalled(): boolean {
  return backgroundExitHookInstalled
}

/**
 * Start, read, stop and list background tasks for one workspace.
 *
 * A task lives as long as this object and its child: it survives a run, and it
 * dies on {@link dispose} — which `runtime.close()` and `ModuleWorker.dispose()`
 * both reach. Deliberately *not* on a run's `RunHandle.dispose()`: a task killed
 * at the end of the turn that started it could never be announced on the next
 * turn, which is the whole point of the notice.
 */
export class BackgroundTasks {
  readonly #dir: string
  readonly #now: () => number
  readonly #hostPid: number
  readonly #hostStartedAt: number
  readonly #maxTasks: number
  readonly #maxLogBytes: number
  readonly #keepLogBytes: number
  readonly #maxTotalLogBytes: number
  readonly #shortExitGraceMs: number
  readonly #records = new Map<string, TaskState>()
  #loaded = false

  constructor(options: BackgroundTasksOptions) {
    this.#dir = options.dir
    this.#now = options.now ?? (() => Date.now())
    this.#hostPid = options.hostPid ?? process.pid
    this.#hostStartedAt = Math.round(this.#now() - process.uptime() * 1_000)
    this.#maxTasks = options.maxTasks ?? MAX_TASKS
    this.#maxLogBytes = options.maxLogBytes ?? MAX_LOG_BYTES
    this.#keepLogBytes = options.keepLogBytes ?? KEEP_LOG_BYTES
    this.#maxTotalLogBytes = options.maxTotalLogBytes ?? MAX_TOTAL_LOG_BYTES
    this.#shortExitGraceMs = options.shortExitGraceMs ?? SHORT_EXIT_GRACE_MS
    mkdirSync(this.#dir, { recursive: true })
    const ignore = join(this.#dir, '.gitignore')
    if (!existsSync(ignore)) writeFileSync(ignore, BACKGROUND_GITIGNORE, { mode: 0o600 })
    installBackgroundExitReaper()
  }

  /** The `.z1/bg` this instance owns. */
  get dir(): string {
    return this.#dir
  }

  /** The workspace this store belongs to: `<workspace>/.z1/bg`. */
  get workspace(): string {
    return join(this.#dir, '..', '..')
  }

  /**
   * Spawn a task and return its first snapshot.
   *
   * Spawned exactly like `process.run`: argv only, `shell: false`,
   * `detached: true` for its own process group, `windowsHide: true`, stdin
   * `/dev/null`, and the environment from `baseProcessEnv` — the same one
   * allow-list a `shell` call gets, so a locale-dependent build cannot behave
   * differently depending on which tool started it.
   *
   * A command that cannot start (a port already taken, a missing module) exits
   * within a few milliseconds. Reporting `running` and making the model poll to
   * discover the failure would waste a step, so `start` waits
   * {@link SHORT_EXIT_GRACE_MS} for the exit and reports it in one reply.
   */
  async start(
    request: BackgroundTaskStartRequest & { runId?: string },
  ): Promise<BackgroundTaskSnapshot> {
    this.#ensureLoaded()
    const command = request.command
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw new BackgroundTaskError('E_ARG', 'background.start requires a non-empty command')
    }
    const args = request.args === undefined ? [] : [...request.args]
    if (args.some((entry) => typeof entry !== 'string')) {
      throw new BackgroundTaskError('E_ARG', 'background.start.args must be an array of strings')
    }
    const argvBytes = Buffer.byteLength(JSON.stringify([command, ...args]))
    if (argvBytes > MAX_ARGV_BYTES) {
      throw new BackgroundTaskError(
        'E_ARG',
        `the command and its args are ${String(argvBytes)} bytes, and a record holds at most ${String(MAX_ARGV_BYTES)}`,
      )
    }
    const overrides: Record<string, string> = {}
    for (const [key, value] of Object.entries(request.env ?? {})) {
      if (!ENV_KEY.test(key)) {
        throw new BackgroundTaskError('E_ENV', `background.start.env.${key} is not a variable name`)
      }
      if (typeof value !== 'string') {
        throw new BackgroundTaskError('E_ENV', `background.start.env.${key} must be a string`)
      }
      overrides[key] = value
    }

    const active = [...this.#records.values()].filter(
      (state) => !isTerminalBackgroundState(state.file.state),
    ).length
    if (active >= this.#maxTasks) {
      throw new BackgroundTaskError(
        'E_TOO_MANY',
        `${String(this.#maxTasks)} tasks are already running`,
      )
    }
    this.#prune()

    const workspace = this.workspace
    const cwd = request.cwd ?? workspace
    const id = `bg_${randomBytes(4).toString('hex')}`
    const taskDir = join(this.#dir, id)
    const logPath = join(taskDir, BACKGROUND_LOG_FILE)
    mkdirSync(taskDir, { recursive: true })
    // An empty log exists from the first instant, so a read before the first
    // byte is a 0-byte file and not a missing one.
    writeFileSync(logPath, '', { mode: 0o600 })

    let env: Record<string, string>
    try {
      env = baseProcessEnv(overrides)
    } catch (error) {
      rmSync(taskDir, { recursive: true, force: true })
      throw new BackgroundTaskError('E_ENV', error instanceof Error ? error.message : String(error))
    }

    let record: BackgroundTaskRecord = {
      schemaVersion: BACKGROUND_SCHEMA_VERSION,
      id,
      state: 'running',
      command,
      args,
      cwd,
      cwdLabel: cwdLabelOf(cwd, workspace),
      pid: null,
      pgid: null,
      host: { pid: this.#hostPid, startedAt: this.#hostStartedAt, workspace },
      runId: request.runId ?? '',
      startedAt: this.#now(),
      endedAt: null,
      exitCode: null,
      signal: null,
      killSignal: null,
      stoppedBy: null,
      droppedBytes: 0,
      retainedBytes: 0,
      capped: false,
      binaryChunks: 0,
      readCursor: 0,
      notified: false,
      revision: 0,
    }

    let child: ChildProcess
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        // Own process group: a dev server's children die with one group signal.
        detached: true,
        // Same reason as `process.run`: without it Windows opens a console
        // window for the child, and a background process is supposed to be unseen.
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      rmSync(taskDir, { recursive: true, force: true })
      throw new BackgroundTaskError(
        'E_NO_SPAWN',
        `cannot spawn "${command}": ${error instanceof Error ? error.message : String(error)}`,
      )
    }

    let settle: () => void = () => {}
    const exited = new Promise<void>((resolve) => {
      settle = resolve
    })
    const pid = child.pid ?? null
    if (pid !== null) {
      record = {
        ...record,
        pid,
        // `detached: true` makes the child a group leader on POSIX; Windows has
        // no groups, and `taskkill /T` walks the tree instead.
        pgid: process.platform === 'win32' ? null : pid,
      }
    }
    const state: TaskState = {
      taskDir,
      file: record,
      child,
      fileBytes: 0,
      decoders: { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') },
      exitInfo: undefined,
      spawnError: undefined,
      killTimer: undefined,
      drainTimer: undefined,
      exited,
      settle,
    }
    try {
      state.file = persist(state)
    } catch (error) {
      if (pid !== null) signalBackgroundGroup({ pid, pgid: pid, child }, 'SIGKILL')
      rmSync(taskDir, { recursive: true, force: true })
      throw error
    }
    this.#records.set(id, state)
    if (pid !== null) liveBackgroundGroups.add(pid)

    child.stdout?.on('data', (chunk: Buffer) => {
      const decoders = state.decoders
      if (decoders === undefined) return
      const decoded = decodeChunk(decoders.stdout, chunk)
      // The marker count is the only signal a model has that a task is writing
      // something other than text, and `list` shows it as `bin=N`.
      if (decoded.binary) state.file.binaryChunks += 1
      this.#append(state, decoded.text)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const decoders = state.decoders
      if (decoders === undefined) return
      const decoded = decodeChunk(decoders.stderr, chunk)
      if (decoded.binary) state.file.binaryChunks += 1
      this.#append(state, decoded.text)
    })
    child.on('exit', (code, signal) => {
      state.exitInfo = { code, signal }
      // The leader is gone; whatever is left in its group is an orphan no tool
      // can reach, so sweep it now (which also closes an inherited pipe).
      this.#signal(state, 'SIGKILL')
      state.drainTimer = setTimeout(() => {
        this.#terminate(state, state.exitInfo?.code ?? null, state.exitInfo?.signal ?? null)
      }, EXIT_DRAIN_GRACE_MS)
      state.drainTimer.unref?.()
    })
    child.on('close', (code, signal) => {
      this.#terminate(
        state,
        code ?? state.exitInfo?.code ?? null,
        signal ?? state.exitInfo?.signal ?? null,
      )
    })
    child.on('error', (error: Error & { code?: string }) => {
      // A spawn failure (`ENOENT`) never emits `exit`; surface it as output and
      // an exit, so `background.start` can report the reason in one reply.
      state.spawnError = error
      this.#append(state, `${error.message}\n`)
      this.#terminate(state, 127, null)
    })

    // `spawn` reports ENOENT asynchronously; a start that answers `running` and
    // then dies three milliseconds later is a wasted step for the model.
    await Promise.race([exited, delay(this.#shortExitGraceMs)])
    if (state.spawnError !== undefined) {
      const detail = noSpawnDetail(state.spawnError, command, env['PATH'] ?? '')
      this.#records.delete(id)
      rmSync(taskDir, { recursive: true, force: true })
      throw new BackgroundTaskError('E_NO_SPAWN', detail)
    }
    return this.#snapshot(state, 0, MAX_OUTPUT_CHUNK)
  }

  /**
   * The head of a task's output at an absolute byte cursor.
   *
   * A read always succeeds: a cursor inside the client's own history, a cursor
   * before the retained window and a cursor past the end are all reported as
   * facts, never as errors, because a model can do nothing about the lost head
   * and an error code would invite a retry loop.
   */
  read(request: BackgroundTaskReadRequest): BackgroundTaskSnapshot {
    const state = this.#require(request.id)
    const cursor = request.cursor ?? 0
    if (!Number.isInteger(cursor) || cursor < 0) {
      throw new BackgroundTaskError('E_CURSOR', 'background.output.cursor must be at least 0')
    }
    const requested = request.limit ?? MAX_OUTPUT_CHUNK
    if (!Number.isInteger(requested) || requested < 1) {
      throw new BackgroundTaskError('E_LIMIT', 'background.output.limit must be at least 1')
    }
    const snapshot = this.#snapshot(state, cursor, Math.min(requested, MAX_OUTPUT_LIMIT))
    // The model's cursor, so `size - readCursor` is always "bytes this reader
    // has not seen" — the number the notice quotes. Monotonic: a stale read
    // must not un-read bytes.
    if (snapshot.cursor > state.file.readCursor) {
      state.file = persist(state, { readCursor: snapshot.cursor })
      return { ...snapshot, readCursor: state.file.readCursor }
    }
    return snapshot
  }

  /**
   * Stop a task: SIGTERM to the group, SIGKILL after {@link KILL_GRACE_MS}.
   *
   * The record says `stopping` and `killSignal` **before** the signal is sent,
   * so a crash between the two leaves a record that says a kill was attempted.
   * Waiting {@link STOP_WAIT_MS} for the fact is what lets the common case be
   * one clean line instead of "stopping, check again".
   */
  async stop(request: {
    id: string
    signal?: NodeJS.Signals
    stoppedBy?: 'model' | 'console' | 'run-end'
  }): Promise<BackgroundTaskSnapshot> {
    const state = this.#require(request.id)
    const signal = request.signal ?? 'SIGTERM'
    if (!isSignal(signal)) {
      throw new BackgroundTaskError(
        'E_ARG',
        `background.stop.signal must be one of ${BACKGROUND_SIGNALS.join(', ')}`,
      )
    }
    if (isTerminalBackgroundState(state.file.state)) {
      // Already gone: report the exit, do not pretend a signal changed it.
      return this.#meta(state)
    }
    state.file = persist(state, {
      state: 'stopping',
      killSignal: signal,
      stoppedBy: request.stoppedBy ?? 'model',
    })
    this.#signal(state, signal)
    if (state.killTimer !== undefined) {
      clearTimeout(state.killTimer)
      state.killTimer = undefined
    }
    if (signal !== 'SIGKILL') {
      // A process that ignores the polite signal must not outlive the session.
      state.killTimer = setTimeout(() => {
        if (state.file.endedAt !== null) return
        state.file = persist(state, { killSignal: 'SIGKILL' })
        this.#signal(state, 'SIGKILL')
      }, KILL_GRACE_MS)
      state.killTimer.unref?.()
    }
    if (state.file.endedAt === null && state.exited !== undefined) {
      await Promise.race([state.exited, delay(STOP_WAIT_MS)])
    }
    return this.#meta(state)
  }

  /** Every task this host knows, oldest first. */
  list(): readonly BackgroundTaskSnapshot[] {
    this.#ensureLoaded()
    return [...this.#records.values()]
      .sort((left, right) => left.file.startedAt - right.file.startedAt)
      .map((state) => this.#meta(state))
  }

  /**
   * Kill every group and drop the registry: `runtime.close()`, and a disposed
   * worker, reach this. SIGTERM first, a bounded grace for a clean shutdown,
   * then SIGKILL to whatever is left; each record settles with
   * `stoppedBy: "run-end"`, so a later reader can tell a person's stop from a
   * host shutdown.
   */
  async dispose(graceMs: number = KILL_GRACE_MS): Promise<void> {
    this.#ensureLoaded()
    // Only the tasks **this instance** spawned: one process hosts a worker per
    // module, each with its own `BackgroundTasks`, and disposing one must not
    // end another's dev server. A record read back from disk has no child and
    // is never this instance's to kill.
    const live = [...this.#records.values()].filter(
      (state) =>
        state.child !== undefined &&
        state.file.host.pid === this.#hostPid &&
        !isTerminalBackgroundState(state.file.state),
    )
    for (const state of live) {
      if (state.killTimer !== undefined) {
        clearTimeout(state.killTimer)
        state.killTimer = undefined
      }
      state.file = persist(state, {
        state: 'stopping',
        killSignal: 'SIGTERM',
        stoppedBy: 'run-end',
      })
      this.#signal(state, 'SIGTERM')
    }
    if (live.length > 0) {
      await Promise.race([
        Promise.all(live.map((state) => state.exited ?? Promise.resolve())),
        delay(graceMs),
      ])
      for (const state of live) {
        if (state.file.endedAt !== null || state.file.killSignal === 'SIGKILL') continue
        state.file = persist(state, { killSignal: 'SIGKILL' })
        this.#signal(state, 'SIGKILL')
      }
      await Promise.race([
        Promise.all(live.map((state) => state.exited ?? Promise.resolve())),
        delay(POST_KILL_SETTLE_MS),
      ])
      // A force-killed child reports no usable exit status, and dispose cannot
      // wait for one: settle the record as the kill it was, so the next reader
      // is not told a task is running when its group is gone.
      for (const state of live) {
        if (state.file.endedAt !== null) continue
        this.#terminate(state, null, 'SIGKILL')
      }
    }
    this.#records.clear()
  }

  // ---- internals -----------------------------------------------------------

  #ensureLoaded(): void {
    if (this.#loaded) return
    this.#loaded = true
    let entries: string[]
    try {
      entries = readdirSync(this.#dir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (!TASK_ID.test(entry) || this.#records.has(entry)) continue
      const taskDir = join(this.#dir, entry)
      const file = readBackgroundTaskRecord(taskDir)
      if (file === undefined || file.id !== entry) continue
      const state: TaskState = {
        taskDir,
        file,
        child: undefined,
        fileBytes: backgroundLogBytes(this.#dir, entry),
        decoders: undefined,
        exitInfo: undefined,
        spawnError: undefined,
        killTimer: undefined,
        drainTimer: undefined,
        exited: undefined,
        settle: undefined,
      }
      this.#records.set(entry, state)
      this.#reconcile(state)
    }
    // A workspace that filled up while a previous host was alive has nobody to
    // wait for another `start`: the budget is checked exactly when these records
    // become visible again.
    this.#enforceBudget()
  }

  /**
   * Fold a file shorter than its record into `droppedBytes`, once, at load.
   *
   * Only a compaction shortens `out.log`, and it now renames the file before it
   * writes the record, so this state is a crash in that window. Writing the
   * derived drop down is what keeps every later record write consistent: a
   * patch that carried the old `droppedBytes` together with the file's new
   * length would read as a compaction that had not happened.
   */
  #reconcile(state: TaskState): void {
    const logPath = join(state.taskDir, BACKGROUND_LOG_FILE)
    let fileBytes = 0
    try {
      fileBytes = statSync(logPath).size
    } catch {
      return
    }
    const { droppedBytes } = reconcileDroppedBytes(state.file, fileBytes, true)
    if (droppedBytes === state.file.droppedBytes) return
    state.file = persist(state, {
      droppedBytes,
      retainedBytes: fileBytes,
      capped: true,
    })
    state.fileBytes = fileBytes
  }

  #require(id: string): TaskState {
    if (typeof id !== 'string' || id.length === 0) {
      throw new BackgroundTaskError('E_ARG', 'background.output.id must be a non-empty string')
    }
    this.#ensureLoaded()
    const state = this.#records.get(id)
    if (state === undefined) throw new BackgroundTaskError('E_UNKNOWN_ID', `no task "${id}"`)
    return state
  }

  /** Remove finished tasks past {@link KEEP_FINISHED_TASKS} or {@link KEEP_DAYS}. */
  #prune(): void {
    const finished = [...this.#records.values()]
      .filter((state) => isTerminalBackgroundState(state.file.state))
      .sort((left, right) => (right.file.endedAt ?? 0) - (left.file.endedAt ?? 0))
    const cutoff = this.#now() - KEEP_DAYS * 86_400_000
    finished.forEach((state, index) => {
      const tooMany = index >= KEEP_FINISHED_TASKS
      const tooOld = (state.file.endedAt ?? 0) < cutoff
      if (!tooMany && !tooOld) return
      rmSync(state.taskDir, { recursive: true, force: true })
      this.#records.delete(state.file.id)
    })
    this.#enforceBudget()
  }

  /** Bytes of `out.log` this store holds across every task it knows. */
  #totalLogBytes(): number {
    let total = 0
    for (const state of this.#records.values()) total += state.fileBytes
    return total
  }

  /**
   * Delete the oldest finished tasks until `.z1/bg` fits
   * {@link MAX_TOTAL_LOG_BYTES}.
   *
   * The budget is spent on logs, which is where the ceiling came from: fifty
   * records of an 8 MiB cap each, and nothing but `start()` ever looked at
   * them. Enforcement sits on the append path, so a workspace that keeps
   * spawning chatty tasks converges on the budget by itself, and on load, so a
   * workspace left overflowing by a dead host is trimmed the first time a
   * record is read.
   *
   * A task leaves whole — record and log together. Shortening a log below its
   * own cap would have to claim bytes were dropped by a compaction that never
   * ran; the per-task cap is the only place a stream is shortened, and it says
   * so in `droppedBytes`. A later read of an evicted id is `E_UNKNOWN_ID`, which
   * is true, rather than a shorter stream pretending to be the whole one. A task
   * that is still running is never evicted: its child is alive and its record is
   * the caller's only handle on it, so a workspace of running tasks may exceed
   * the budget (each one still capped by {@link MAX_LOG_BYTES}), and the newest
   * finished task stays as the one a person is about to read.
   */
  #enforceBudget(): void {
    let total = this.#totalLogBytes()
    if (total <= this.#maxTotalLogBytes) return
    const finished = [...this.#records.values()].filter(
      (state) => isTerminalBackgroundState(state.file.state) && state.child === undefined,
    )
    const evictable = finished
      .sort(
        (left, right) =>
          (left.file.endedAt ?? left.file.startedAt) -
          (right.file.endedAt ?? right.file.startedAt),
      )
      .slice(0, -1)
    for (const state of evictable) {
      if (total <= this.#maxTotalLogBytes) break
      total -= state.fileBytes
      rmSync(state.taskDir, { recursive: true, force: true })
      this.#records.delete(state.file.id)
    }
  }

  #signal(state: TaskState, signal: NodeJS.Signals): void {
    signalBackgroundGroup(
      { pid: state.file.pid, pgid: state.file.pgid, child: state.child },
      signal,
    )
  }

  /**
   * Append decoded text to `out.log`, in byte-bounded pieces.
   *
   * The piece budget is `min(64 KiB, max - keep)`, so after a compaction the
   * piece always fits and the file can never pass its cap — with the shipped
   * numbers that is 64 KiB against a 4 MiB window. Compaction runs *before* the
   * piece that would overflow, on this tick and never inside a read, so
   * `background.output` never pays for it. The workspace budget is settled
   * after a piece lands, because that is the only moment `.z1/bg` grows.
   */
  #append(state: TaskState, text: string): void {
    if (text.length === 0 || state.file.endedAt !== null) return
    const logPath = join(state.taskDir, BACKGROUND_LOG_FILE)
    const budget = Math.max(4, Math.min(MAX_APPEND_BYTES, this.#maxLogBytes - this.#keepLogBytes))
    let offset = 0
    while (offset < text.length) {
      let bytes = 0
      let end = offset
      while (end < text.length) {
        const code = text.codePointAt(end) ?? 0
        const size = utf8Length(code)
        if (bytes + size > budget && end > offset) break
        bytes += size
        // Never cut a surrogate pair in half.
        end += code > 0xffff ? 2 : 1
      }
      if (end === offset) {
        // A single character wider than the budget still has to go somewhere.
        const code = text.codePointAt(offset) ?? 0
        end = offset + (code > 0xffff ? 2 : 1)
        bytes = utf8Length(code)
      }
      const piece = text.slice(offset, end)
      if (state.fileBytes + bytes > this.#maxLogBytes) this.#compact(state)
      try {
        appendFileSync(logPath, piece)
      } catch {
        // A log that cannot be written must not kill the child: the task's exit
        // status is the fact the model asked for.
        return
      }
      state.fileBytes += bytes
      state.file.retainedBytes = state.fileBytes
      offset = end
      this.#enforceBudget()
    }
  }

  /**
   * Keep the newest {@link KEEP_LOG_BYTES}: the file first, then the record.
   *
   * The record that describes the long file is written before the rename, so a
   * crash after the rename still says how long the file was; the record that
   * names the drop is written after it. A crash in that window therefore reads
   * as "the file lost its head", which {@link reconcileDroppedBytes} turns into
   * the same `droppedBytes + fileBytes` the record had before — size and cursor
   * map unchanged, and one extra `truncated` read for a cursor whose bytes are
   * really gone. The reverse order would record a drop the file has not made,
   * and every read after the restart would be shifted by it for good.
   *
   * The kept head is moved to a character boundary, which is what keeps
   * `out.log` valid UTF-8 by construction.
   */
  #compact(state: TaskState): void {
    const logPath = join(state.taskDir, BACKGROUND_LOG_FILE)
    let current = Buffer.alloc(0)
    try {
      current = readFileSync(logPath)
    } catch {
      current = Buffer.alloc(0)
    }
    state.fileBytes = current.length
    // The pre-state: what the file holds now, before anything is moved. A crash
    // after this line leaves a record that is true of the file as it still is.
    state.file = persist(state, { retainedBytes: current.length })
    let start = Math.max(0, current.length - this.#keepLogBytes)
    for (let steps = 0; steps < 3 && isContinuation(current[start]); steps += 1) start += 1
    const tail = current.subarray(start)
    const temp = join(state.taskDir, `${BACKGROUND_LOG_FILE}.tmp`)
    writeFileSync(temp, tail, { mode: 0o600 })
    renameSync(temp, logPath)
    // The post-state: the drop the file has now actually taken.
    state.file = persist(state, {
      droppedBytes: state.file.droppedBytes + start,
      retainedBytes: tail.length,
      capped: state.file.capped || start > 0,
    })
    state.fileBytes = tail.length
  }

  #terminate(state: TaskState, code: number | null, signal: NodeJS.Signals | null): void {
    if (state.file.endedAt !== null) return
    if (state.drainTimer !== undefined) {
      clearTimeout(state.drainTimer)
      state.drainTimer = undefined
    }
    // Flush a torn multi-byte sequence now that no more bytes can arrive.
    const out = state.decoders?.stdout.end() ?? ''
    if (out.length > 0) this.#append(state, out)
    const err = state.decoders?.stderr.end() ?? ''
    if (err.length > 0) this.#append(state, err)
    state.decoders = undefined
    if (state.killTimer !== undefined) {
      clearTimeout(state.killTimer)
      state.killTimer = undefined
    }
    const nextState: BackgroundTaskStatus =
      state.file.state === 'orphaned'
        ? 'orphaned'
        : state.file.killSignal === null
          ? 'exited'
          : 'killed'
    state.file = persist(state, {
      state: nextState,
      exitCode: code,
      signal: signal ?? state.file.signal,
      endedAt: this.#now(),
      retainedBytes: state.fileBytes,
    })
    if (state.file.pid !== null) unregisterBackgroundGroup(state.file.pid)
    state.child = undefined
    state.settle?.()
  }

  /**
   * The stream extent this record describes, resolved against `out.log`.
   *
   * Every cursor is mapped through here, so a record left one compaction behind
   * the file and a record that names the drop agree on both `size` and the
   * cursor arithmetic. {@link reconcileDroppedBytes} explains the derivation.
   */
  #extent(state: TaskState): {
    dropped: number
    fileBytes: number
    size: number
    missing: number
  } {
    const logPath = join(state.taskDir, BACKGROUND_LOG_FILE)
    let fileBytes = 0
    let present = true
    try {
      fileBytes = statSync(logPath).size
    } catch {
      present = false
    }
    const { droppedBytes, missingBytes } = reconcileDroppedBytes(state.file, fileBytes, present)
    return {
      dropped: droppedBytes,
      fileBytes,
      size: droppedBytes + fileBytes,
      missing: missingBytes,
    }
  }

  /**
   * The exact byte-range algorithm: one `pread` with 3 bytes of slop a side,
   * never handing back half a character, and a cursor that only ever counts
   * bytes actually returned.
   */
  #window(
    state: TaskState,
    cursor: number,
    limit: number,
  ): {
    size: number
    text: string
    cursor: number
    more: boolean
    truncated: boolean
    missing: number
    dropped: number
  } {
    const logPath = join(state.taskDir, BACKGROUND_LOG_FILE)
    const { dropped, fileBytes, size, missing } = this.#extent(state)
    const truncated = cursor < dropped
    const from = truncated ? 0 : Math.min(Math.max(0, cursor - dropped), fileBytes)
    const end = Math.min(fileBytes, from + Math.max(0, limit))
    const rawStart = Math.max(0, from - 3)
    let raw = Buffer.alloc(0)
    if (end > rawStart) {
      const length = Math.min(fileBytes - rawStart, end - rawStart + 3)
      if (length > 0) {
        const buffer = Buffer.alloc(length)
        let fd: number | undefined
        try {
          fd = openSync(logPath, 'r')
          readSync(fd, buffer, 0, length, rawStart)
          raw = buffer
        } catch {
          raw = Buffer.alloc(0)
        } finally {
          if (fd !== undefined) closeSync(fd)
        }
      }
    }
    // Front: a cursor inside a character starts at the next one, so the reply
    // is whole characters from the first. It does not move the returned cursor,
    // which counts bytes from `end` only.
    let bot = Math.max(0, from - rawStart)
    for (let steps = 0; steps < 3 && isContinuation(raw[bot]); steps += 1) bot += 1
    let top = Math.max(0, end - rawStart)
    if (end < fileBytes) {
      // Back: never hand back half a character at the end of the window.
      const drop = incompleteUtf8Tail(raw.subarray(bot, top))
      if (drop > 0) {
        if (top - drop > bot) top -= drop
        // The trim would empty the window: the limit landed inside the first
        // character, so return it whole (up to 3 bytes over the limit) rather
        // than answer with nothing and stall a cursor walker.
        else top = Math.min(raw.length, bot + sequenceLength(raw[bot]))
      }
    }
    if (top < bot) top = bot
    const text = raw.subarray(bot, top).toString('utf8')
    const next = Math.min(size, dropped + rawStart + top)
    return { size, text, cursor: next, more: next < size, truncated, missing, dropped }
  }

  #snapshot(state: TaskState, cursor: number, limit: number): BackgroundTaskSnapshot {
    const window = this.#window(state, cursor, Math.min(limit, MAX_OUTPUT_LIMIT))
    return this.#describe(state, window, window.text)
  }

  /** A snapshot with no body: what `stop` and `list` need. */
  #meta(state: TaskState): BackgroundTaskSnapshot {
    const { dropped, size, missing } = this.#extent(state)
    const cursor = Math.min(state.file.readCursor, size)
    return this.#describe(
      state,
      {
        size,
        cursor,
        more: cursor < size,
        truncated: cursor < dropped,
        missing,
        dropped,
      },
      '',
    )
  }

  #describe(
    state: TaskState,
    window: {
      size: number
      cursor: number
      more: boolean
      truncated: boolean
      missing: number
      dropped: number
    },
    output: string,
  ): BackgroundTaskSnapshot {
    const file = state.file
    return {
      id: file.id,
      ...(file.pid === null ? {} : { pid: file.pid }),
      command: file.command,
      args: [...file.args],
      ...(file.cwd === '' ? {} : { cwd: file.cwd }),
      status: file.state,
      exitCode: file.exitCode,
      signal: file.signal,
      killSignal: file.killSignal,
      startedAt: file.startedAt,
      endedAt: file.endedAt,
      cursor: window.cursor,
      size: window.size,
      more: window.more,
      droppedBytes: window.dropped,
      output,
      truncated: window.truncated,
      capped: file.capped,
      logPath: join(state.taskDir, BACKGROUND_LOG_FILE),
      readCursor: file.readCursor,
      ...(window.missing > 0 ? { missingBytes: window.missing } : {}),
    }
  }
}

/** Write this task's record into its own directory, moving `revision` by one. */
function persist(state: TaskState, patch: Partial<BackgroundTaskRecord> = {}): BackgroundTaskRecord {
  return writeBackgroundTaskRecord(state.taskDir, { ...state.file, ...patch })
}

/**
 * The `E_NO_SPAWN` detail for an async spawn failure.
 *
 * `process-run.ts`'s ENOENT sentence is reused verbatim, including the
 * "contains a space" clause: a model passing `"npx build"` as one command is
 * the single most common mistake an argv-only tool meets, and the sentence that
 * explains it already exists.
 */
function noSpawnDetail(error: Error, command: string, pathValue: string): string {
  const code = (error as NodeJS.ErrnoException).code
  if (code !== 'ENOENT') return error.message
  const spaced = /\s/.test(command)
    ? ` "${command}" contains a space, but a command is one executable name, not a shell line — pass arguments in "args".`
    : ''
  return (
    `ENOENT — no executable named "${command}" was found on PATH (${pathValue || 'empty'}).` +
    spaced +
    ` Check the name with \`which ${command}\`, or pass an absolute path.`
  )
}
