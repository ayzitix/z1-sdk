/**
 * Brokered process execution for module code.
 *
 * The command is always spawned directly (`shell: false`) with an argv array, so
 * nothing in `args` is ever interpreted by a shell.
 *
 * stdout and stderr are collected as one tagged stream, so the interleaving the
 * process produced survives into {@link ProcessRunResult.segments}; the flat
 * `stdout`/`stderr` strings are only a convenience for callers that do not care
 * about order.
 *
 * The child is spawned `detached` and owned by its own process group, so a
 * deadline signals the whole tree: SIGTERM, a short grace, then SIGKILL on
 * POSIX, and `taskkill /T` followed by `taskkill /T /F` on Windows, where a
 * plain kill reaches the leader only. The same pair ends an aborted run.
 *
 * The result is built from the child's `exit`, not from `close`: `close` also
 * waits for the stdio pipes to close, and a grandchild that inherited them can
 * hold them open long after its parent is gone. The drain after the exit gives
 * such a pipe a moment to deliver its tail, then the streams are destroyed — a
 * leftover write end can delay bytes, never the result. Output is capped across
 * both streams: past the cap the extra bytes are drained and discarded, the
 * child keeps running, and the result reports `outputLimit` rather than
 * pretending the cap was a kill.
 *
 * Non-UTF-8 or NUL-bearing output is reported as `binary` per segment instead of
 * decoding to U+FFFD soup.
 *
 * The environment is not inherited wholesale: {@link baseProcessEnv} copies a
 * documented allowlist and overlays the request's own keys.
 *
 * @module @z1/node-host/process-run
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'

import type { ProcessRunOutputSegment, ProcessRunResult } from './protocol.ts'

export const DEFAULT_PROCESS_TIMEOUT_MS = 30_000
export const MAX_PROCESS_TIMEOUT_MS = 300_000
export const DEFAULT_PROCESS_MAX_OUTPUT_BYTES = 1024 * 1024
export const MAX_PROCESS_MAX_OUTPUT_BYTES = 5 * 1024 * 1024

/** How long a timed-out group gets after SIGTERM before SIGKILL. */
export const PROCESS_KILL_GRACE_MS = 1_000

/** How long a force-killed group gets to report its exit before the reaper returns. */
const POST_KILL_SETTLE_MS = 1_000

/**
 * How long a pipe may stay silent after the child exited before the result is
 * built without it.
 *
 * A pipe that is still open past its writer's exit belongs to somebody else — a
 * grandchild that inherited the handles — and the run's status does not become
 * truer by waiting longer for it. Every byte that does arrive re-arms the
 * window, so a large tail already in the pipe is still collected in full, up to
 * {@link POST_EXIT_DRAIN_MAX_MS}: a writer that never stops cannot hold the
 * result the way the drain is meant to prevent.
 */
const POST_EXIT_DRAIN_MS = 250

/** Longest a held pipe may delay the result, however much it keeps writing. */
const POST_EXIT_DRAIN_MAX_MS = 2_000

/** Exact variables copied from the host environment. */
export const PROCESS_ENV_ALLOWED_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
]

/** Prefixes copied from the host environment (locales). */
export const PROCESS_ENV_ALLOWED_PREFIXES: readonly string[] = ['LC_']

/** Suffixes copied from the host environment (HTTP_PROXY, NO_PROXY, http_proxy, ...). */
export const PROCESS_ENV_ALLOWED_SUFFIXES: readonly string[] = ['_PROXY']

/**
 * Names a Windows child cannot reliably start without, copied on top of
 * {@link baseProcessEnv}.
 *
 * `SystemRoot` and `PATHEXT` are what `cmd`, `npm` shims and a bare `node` lookup
 * actually need; the rest are paths and counts every process of this user already
 * has, so none of them is a secret. The list deliberately does **not** widen
 * `baseProcessEnv`, whose threat model is module code the host runs: a host child
 * the user wrote down (an MCP server, a hook) gets these, a module's `process.run`
 * does not. It lives here rather than in `@z1/mcp` because two packages now need
 * one list, and two copies of a Windows allowlist is how one of them goes stale.
 */
export const WINDOWS_CHILD_ENV: readonly string[] = [
  'SystemRoot',
  'windir',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'ProgramFiles',
  'ProgramData',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
]

export interface RunProcessOptions {
  cwd: string
  /** Overrides merged on top of {@link baseProcessEnv}. */
  env: Record<string, string>
  timeoutMs: number
  /** Shared stdout+stderr byte budget. */
  maxOutputBytes: number
  /** Everything written to the child's stdin, which is then closed. */
  stdin?: string
  /**
   * An owner that can end the child early.
   *
   * A run that is aborted (Ctrl-C, a cancelled turn) must not wait out the
   * child's deadline: abort signals the group SIGTERM, SIGKILLs whatever is left
   * after {@link PROCESS_KILL_GRACE_MS}, and settles with `cancelled: true` once
   * the child is gone. Without it a 10 s tool makes an interrupt take 10 s.
   */
  signal?: AbortSignal
  /**
   * Hand the argv to the child without Node's own quoting.
   *
   * Only a caller that *is* a shell wants this: `cmd /d /s /c` needs its command
   * line exactly as written (Node escapes an inner quote as `\\"`, which `cmd`
   * does not understand, so a quoted executable path would silently become a
   * different command). Every other child keeps the default quoting.
   */
  windowsVerbatimArguments?: boolean
  /**
   * The execution or service call that asked for this child.
   *
   * A child lives outside the worker: cancelling a module's execution does not
   * stop it, and a module stuck inside `process.run` cannot react to the
   * cancel at all. Tagging the child with its owner is what lets the host kill
   * exactly the child of the call being cancelled — see
   * {@link killRunProcessesFor}. Children without an owner are only reachable
   * through {@link killAllRunProcesses}.
   *
   * An owned child's lifetime is therefore **the call**, not the process. A
   * tool that starts a long-running child (a dev server, a watcher) and returns
   * early keeps it only while nobody cancels that call; on cancel the whole
   * group is SIGTERMed and then SIGKILLed. Before ownership existed such a
   * child survived until the runtime was disposed. A tool that needs a child to
   * outlive its call must use `background.start`, which `BackgroundTasks` owns.
   */
  owner?: RunProcessOwner
}

/** An opaque token identifying the execution or service call that owns a child. */
export type RunProcessOwner = string

/** Owner token for a node execution, unique per worker. */
export function executionProcessOwner(executionId: number): RunProcessOwner {
  return `execution:${executionId}`
}

/** Owner token for a service call, unique per worker. */
export function serviceCallProcessOwner(callId: number): RunProcessOwner {
  return `service-call:${callId}`
}

/** True when `key` is on the inherited-environment allowlist. */
export function isInheritedProcessEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  return (
    PROCESS_ENV_ALLOWED_KEYS.includes(upper) ||
    PROCESS_ENV_ALLOWED_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    PROCESS_ENV_ALLOWED_SUFFIXES.some((suffix) => upper.endsWith(suffix))
  )
}

/**
 * Build the child environment: an allowlist from the host process plus
 * `overrides` (which may add any key, but cannot remove an inherited one).
 *
 * Secrets in the rest of the host environment are deliberately not passed on.
 */
export function baseProcessEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || !isInheritedProcessEnvKey(key)) continue
    const upper = key.toUpperCase()
    // Windows spells the variable `Path`; canonicalise the exact allowlist
    // keys so the child always receives `PATH`. Proxy and locale spellings are
    // preserved because the allowlist deliberately carries both cases.
    env[PROCESS_ENV_ALLOWED_KEYS.includes(upper) ? upper : key] = value
  }
  env['PATH'] = env['PATH'] ?? ''
  for (const key of Object.keys(overrides)) {
    if (key.length === 0 || key.includes('=') || key.includes('\0')) {
      throw new Error(`invalid environment variable name "${key}"`)
    }
  }
  return Object.assign(env, overrides)
}

/** Clamp a numeric option into `[minimum, maximum]`, truncating fractions. */
export function clampProcessOption(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)))
}

/** Strict UTF-8 decoder; a throw means the bytes are not text. */
const UTF8 = new TextDecoder('utf-8', { fatal: true })

/**
 * Bytes to drop from the tail so a capped buffer ends on a code-point boundary.
 *
 * Only the final segment can be cut mid-character, and the result is 0..3, so
 * the cost is bounded.
 */
export function incompleteUtf8Tail(bytes: Buffer): number {
  const limit = Math.min(3, bytes.length)
  for (let drop = 1; drop <= limit; drop += 1) {
    const byte = bytes[bytes.length - drop]
    if (byte === undefined) return 0
    if ((byte & 0b1100_0000) === 0b1000_0000) continue // continuation byte
    if ((byte & 0b1000_0000) === 0) return drop === 1 ? 0 : drop
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2
    return drop === need ? 0 : drop
  }
  return 0
}

/** Decode one finished stream run, flagging NUL bytes and invalid UTF-8. */
function decodeRun(bytes: Buffer): { text: string; binary: boolean } {
  if (bytes.includes(0)) return { text: '', binary: true }
  try {
    return { text: UTF8.decode(bytes), binary: false }
  } catch {
    return { text: '', binary: true }
  }
}

interface PendingSegment {
  stream: 'stdout' | 'stderr'
  parts: Buffer[]
  bytes: number
}

/**
 * Live `runProcess` children by pid.
 *
 * `detached: true` puts each child in its own process group, which is what
 * makes the timeout sweep work — and also what lets it outlive the host that
 * spawned it. Nothing else owns these children: `BackgroundTasks` keeps its own
 * registry of `background.start` groups, so a host shutdown would leave every
 * in-flight `process.run` running. This registry is what makes them ownable, so
 * they can be reaped on dispose and on process exit.
 *
 * Entries are removed on `exit` and `error`; a pid is only ever signalled
 * while its own record is still in the map.
 */
const liveRunProcesses = new Map<number, ChildProcess>()

/**
 * The same children, grouped by the execution or service call that spawned
 * them.
 *
 * `liveRunProcesses` answers "everything"; this index answers "the children of
 * *this* call", which is what a cancel needs: one child must not be able to
 * outlive the call that started it, but killing a sibling call's child is just
 * as wrong. Both registries are written and cleared together, under the same
 * identity guards, so an owner never outlives its last child.
 */
const liveRunProcessesByOwner = new Map<RunProcessOwner, Set<ChildProcess>>()

/**
 * Signal a child's process group, falling back to the child alone.
 *
 * Exported as {@link signalProcessGroup} so a host child that is *not* a
 * `process.run` call — an MCP server — is signalled exactly the way a module
 * child is: the group, not the pid, so a wrapper script's own child goes too.
 */
function signalGroupOf(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined) return
  // A negative pid is a POSIX process *group*. Windows has no such thing, and
  // `process.kill(-pid, …)` there fails with ESRCH — the same code POSIX uses
  // for "nothing is there". Attempting it first would therefore read "this
  // platform has no groups" as "the child is already gone" and signal nothing at
  // all, which is how a timed-out child used to survive its own timeout.
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      // ESRCH: the group is already gone; nothing to signal.
      if (code === 'ESRCH') return
    }
  }
  try {
    child.kill(signal)
  } catch {
    // The child may have exited between the group attempt and this call.
  }
}

/**
 * `taskkill /PID <pid> /T [/F]`: the only equivalent of a group signal on
 * Windows, and the same call `background.ts` makes for a stopped task.
 *
 * `/T` walks the tree through the parent pid Windows records at creation, so the
 * leader has to be there when this runs: on a pid that has already exited,
 * taskkill answers "not found" and the children become unreachable, which is why
 * the polite stage of {@link stopRunTree} must not be the thing that kills the
 * leader. `/F` is what a console child honours — without it taskkill reports
 * "can only be terminated forcefully (with /F option)" and terminates nothing.
 */
function taskkillTree(pid: number, force: boolean): void {
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], {
      windowsHide: true,
      stdio: 'ignore',
    })
  } catch {
    // taskkill is missing or the tree is already gone; forcing the leader is the
    // backstop for both.
  }
}

/**
 * Ask a run's whole tree to stop, then force it: the one pair a deadline and an
 * abort both use.
 *
 * POSIX signals the process group, `SIGTERM` first and `SIGKILL` after the
 * grace. Windows has neither a group nor a trappable signal, so both stages are
 * `taskkill` on the tree: `child.kill` there is `TerminateProcess` on the leader
 * alone, and a leader killed that way takes with it the pid `/T` needs to find
 * its children — the grandchild that inherited the pipes then survives with
 * nothing left that could reach it. The polite stage is therefore a genuine
 * request (`/T` without `/F`), which a console child refuses; the grace is spent
 * on that request so the force stage still finds a tree to kill.
 */
function stopRunTree(child: ChildProcess, force: boolean): void {
  if (process.platform !== 'win32') {
    signalGroupOf(child, force ? 'SIGKILL' : 'SIGTERM')
    return
  }
  const pid = child.pid
  if (pid === undefined) return
  taskkillTree(pid, force)
  if (!force) return
  // taskkill can be unavailable or unable to reach a protected child, and a
  // leader that outlives its own deadline is a hang; end it either way.
  signalGroupOf(child, 'SIGKILL')
}

/**
 * Signal a `detached` child so that it actually dies, falling back to a
 * synchronous force-kill when the signal cannot be delivered.
 *
 * On Windows a group signal is not available (`process.kill(-pid)` throws
 * ESRCH, as does `Taskkill` for some protected cases), and a plain SIGTERM to
 * a console-less `detached` child can be swallowed: the process keeps running
 * even though Node stops tracking it. A reaper therefore cannot trust that a
 * SIGTERM landed — it has to notice the child is still there and force it.
 * `child.kill('SIGKILL')` goes through `TerminateProcess` on Windows, so it
 * succeeds where the graceful signal did not.
 */
function reapGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  signalGroupOf(child, signal)
  if (signal === 'SIGKILL' || child.exitCode !== null || child.signalCode !== null) return
  if (!alive(child.pid)) return
  try {
    child.kill('SIGKILL')
  } catch {
    // Already gone.
  }
}

/** True when `pid` is still a live process (signal 0 probe). */
function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'EPERM'
  }
}

/**
 * Pids currently registered as live `runProcess` children.
 *
 * Exposed for tests and diagnostics only: the pids are a snapshot of the
 * registry at call time, and an entry is not a promise that the process is
 * still running (the exit event may not have landed yet).
 */
export function liveRunProcessPids(): readonly number[] {
  return [...liveRunProcesses.keys()]
}

/**
 * Pids currently attributed to `owner`.
 *
 * Same caveats as {@link liveRunProcessPids}; the owner index is diagnostic and
 * a cancel path only. Exposed for tests.
 */
export function liveRunProcessPidsFor(owner: RunProcessOwner): readonly number[] {
  const children = liveRunProcessesByOwner.get(owner)
  if (children === undefined) return []
  const pids: number[] = []
  for (const child of children) {
    if (child.pid !== undefined) pids.push(child.pid)
  }
  return pids
}

/**
 * Record a spawned child in both registries. The identity check on the pid is
 * the same in both, so a reused pid can never be attributed to the wrong child.
 */
function registerRunProcess(child: ChildProcess, pid: number, owner: RunProcessOwner | undefined): void {
  liveRunProcesses.set(pid, child)
  if (owner === undefined) return
  let children = liveRunProcessesByOwner.get(owner)
  if (children === undefined) {
    children = new Set()
    liveRunProcessesByOwner.set(owner, children)
  }
  children.add(child)
}

/**
 * Drop a child from both registries, using the same identity guard for each so
 * a reused pid is never attributed to the wrong child.
 */
function unregisterRunProcess(
  child: ChildProcess,
  pid: number | undefined,
  owner: RunProcessOwner | undefined,
): void {
  if (pid !== undefined && liveRunProcesses.get(pid) === child) {
    liveRunProcesses.delete(pid)
  }
  if (owner === undefined) return
  const children = liveRunProcessesByOwner.get(owner)
  if (children === undefined) return
  children.delete(child)
  if (children.size === 0) liveRunProcessesByOwner.delete(owner)
}

/**
 * Signal a host child's process group, falling back to the child alone.
 *
 * The one export a package that spawns its own long-lived child needs, and the
 * reason it does not grow a registry of its own: `detached: true` makes the
 * child a group leader, and only `-pid` reaches what the child itself started.
 */
export function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  signalGroupOf(child, signal)
}

/**
 * Adopt a child this package spawned into the host's live-child registry.
 *
 * Registered with **no owner**, because an MCP server belongs to no execution
 * and no service call: it is one child per configured server, for the life of
 * the process. That is enough for what the registry is for — `process.on('exit')`
 * SIGKILLs the group even when `runtime.close()` never ran (a crash, an
 * unhandled rejection), and `killAllRunProcesses` sweeps it on a module-worker
 * dispose. Losing a server that way is survivable by design: the supervisor
 * treats an unexpected `exit` as a failed start and restarts on the next call
 * with capped backoff, so a sweep costs a spawn, not a session.
 *
 * The entry is dropped on `exit`/`error`, under the same identity guard the
 * registry uses internally, so a reused pid is never signalled.
 */
export function trackHostChild(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) return
  registerRunProcess(child, pid, undefined)
  child.once('exit', () => {
    unregisterRunProcess(child, pid, undefined)
  })
  child.once('error', () => {
    unregisterRunProcess(child, pid, undefined)
  })
}

/** Drop a child {@link trackHostChild} adopted, without signalling it. */
export function untrackHostChild(child: ChildProcess): void {
  unregisterRunProcess(child, child.pid, undefined)
}

/**
 * Kill every `runProcess` child started by one execution or service call.
 *
 * This is the module-agnostic half of cancellation: a module blocked inside
 * `process.run` cannot observe `ctx.signal` (it is inside the RPC), so the host
 * is the only party that can end the child. Once the child dies the RPC
 * rejects, the node unwinds, and its `cancelled` acknowledgement disarms the
 * worker kill timer — which is why the caller must kill the child *before*
 * sending `cancel`, not after.
 *
 * SIGTERM goes to each process group immediately, SIGKILL to whatever is still
 * alive after `graceMs`. {@link reapGroup} already falls back to a force-kill
 * on Windows, where a console-less `detached` child swallows SIGTERM.
 *
 * The owner index is cleared up front, so the call is idempotent and a second
 * cancel (or a pid reuse) cannot signal the same group twice. Synchronous on
 * purpose: the caller has to be able to kill *and then* send `cancel` without
 * awaiting a grace period. The timer is unref'd, so a pending SIGKILL never
 * keeps the host alive.
 */
export function killRunProcessesFor(
  owner: RunProcessOwner,
  signal: NodeJS.Signals = 'SIGTERM',
  graceMs: number = PROCESS_KILL_GRACE_MS,
): void {
  const children = liveRunProcessesByOwner.get(owner)
  if (children === undefined) return
  // Detach the owner up front: a second cancel finds nothing to signal. The pid
  // entries stay owned by the "everything" path until each child exits (its
  // `exit` handler drops them), so `killAllRunProcesses` still sees them.
  liveRunProcessesByOwner.delete(owner)
  const pending = [...children]
  for (const child of pending) reapGroup(child, signal)
  if (signal === 'SIGKILL') return
  const timer = setTimeout(() => {
    for (const child of pending) {
      // `exit` normally deregisters the child long before this; a signal code
      // is not reported reliably for a signalled group, so ask for the code.
      if (child.exitCode === null && child.signalCode === null) reapGroup(child, 'SIGKILL')
    }
  }, graceMs)
  timer.unref?.()
}

/**
 * Reap every live `runProcess` child: `signal` (SIGTERM by default) to each
 * process group, {@link PROCESS_KILL_GRACE_MS} to let it shut down, then SIGKILL
 * to whatever is left. The registry is cleared up front, so the call is
 * idempotent and a second call (or a later entry with a reused pid) cannot
 * signal anything twice.
 *
 * Used by `ModuleWorker.dispose()` and by the process `exit` hook installed in
 * {@link installRunProcessExitReaper}. It only touches children this process
 * spawned through {@link runProcess}; `background.start` tasks are owned by
 * `BackgroundTasks` and unaffected.
 */
export async function killAllRunProcesses(
  signal: NodeJS.Signals = 'SIGTERM',
  graceMs: number = PROCESS_KILL_GRACE_MS,
): Promise<void> {
  const children = [...liveRunProcesses.values()]
  liveRunProcesses.clear()
  // "Everything" is every owner: the index cannot outlive the pid registry.
  liveRunProcessesByOwner.clear()
  for (const child of children) reapGroup(child, signal)
  if (children.length === 0) return
  await Promise.race([Promise.all(children.map((child) => exited(child))), delay(graceMs)])
  for (const child of children) {
    // `process.killed` is not reported reliably for a signalled group, so ask
    // for the exit code instead: null means it is still running.
    if (child.exitCode === null && child.signalCode === null) {
      reapGroup(child, 'SIGKILL')
    }
  }
  // `exit` can lag a force-kill, and a promise that resolved while the process
  // was still going down would be a lie the caller acts on.
  await Promise.race([Promise.all(children.map((child) => exited(child))), delay(POST_KILL_SETTLE_MS)])
}

/** Synchronous reaper for `process.on('exit')`, where nothing may be awaited. */
function killAllRunProcessesSync(signal: NodeJS.Signals = 'SIGKILL'): void {
  const children = [...liveRunProcesses.values()]
  liveRunProcesses.clear()
  liveRunProcessesByOwner.clear()
  for (const child of children) reapGroup(child, signal)
}

let exitHookInstalled = false

/**
 * Install the one-time `process.on('exit')` reaper.
 *
 * `runtime.close()` reaches `ModuleWorker.dispose()` → {@link killAllRunProcesses},
 * but a host that ends without closing (a one-shot CLI run) never gets there,
 * and an `exit` listener cannot await, so it SIGKILLs the groups directly.
 * Idempotent: repeated runtime creation in one process adds one listener.
 */
export function installRunProcessExitReaper(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', () => {
    killAllRunProcessesSync('SIGKILL')
  })
}

/** Resolve when the child has exited (immediately if it already has). */
function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise<void>((settle) => {
    child.once('exit', () => {
      settle()
    })
  })
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Spawn `command` with `args`, collect up to the byte budget, and resolve with
 * the exit status. Spawn failures (e.g. `ENOENT`) reject with an actionable
 * message.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: RunProcessOptions,
): Promise<ProcessRunResult> {
  return new Promise<ProcessRunResult>((resolve, reject) => {
    const started = Date.now()
    const pending: PendingSegment[] = []
    const maxOutputBytes = options.maxOutputBytes
    let keptBytes = 0
    let outputLimit = false
    let timedOut = false
    let cancelled = false
    let closed = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let graceTimer: NodeJS.Timeout | undefined
    let drainTimer: NodeJS.Timeout | undefined
    /** The child's own exit status, once `exit` has fired. */
    let exitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined
    /** Pipes still open; a held one delays the result by at most the drain. */
    let openPipes = 0
    /** When the drain stops being extended by arriving bytes; 0 until armed. */
    let drainDeadline = 0

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      // Own process group: a timeout can signal the whole tree, and the group
      // is swept for orphans once the leader exits.
      detached: true,
      // On Windows `detached` alone allocates a console *window* for the child,
      // so every tool call flashed one on the user's screen. The process group
      // still works with the window hidden: the tool's output comes back
      // through the pipes, and cancellation still signals the whole tree.
      windowsHide: true,
      windowsVerbatimArguments: options.windowsVerbatimArguments === true,
      stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })

    /**
     * Ask the child's tree to stop, then force it after the grace.
     *
     * The one exit for both the deadline and the abort: {@link stopRunTree} is a
     * group signal on POSIX and a `taskkill` pair on Windows, where the polite
     * stage is the only way the force stage still finds a tree to kill.
     */
    const stopTree = (): void => {
      stopRunTree(child, false)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      graceTimer = setTimeout(() => {
        if (!closed && exitStatus === undefined) stopRunTree(child, true)
      }, PROCESS_KILL_GRACE_MS)
      graceTimer.unref?.()
    }

    // An already-aborted signal must not leave a child running: register and
    // fire, in that order, so the listener cannot miss the event.
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted === true) onAbort()

    const settle = (outcome: ProcessRunResult): void => {
      if (settled) return
      settled = true
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      if (drainTimer !== undefined) clearTimeout(drainTimer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      if (drainTimer !== undefined) clearTimeout(drainTimer)
      options.signal?.removeEventListener('abort', onAbort)
      reject(error)
    }

    /** Drop every pipe this call holds, so a leftover writer cannot keep us here. */
    const releasePipes = (): void => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.stdin?.destroy()
    }

    /**
     * Build the result the child's exit earned, from the bytes collected so far.
     *
     * Called once per run and guarded: `pending` is decoded here, so a second
     * call would decode segments the caller already owns.
     */
    const finish = (): void => {
      if (settled || exitStatus === undefined) return
      const segments: ProcessRunOutputSegment[] = []
      for (let index = 0; index < pending.length; index += 1) {
        const segment = pending[index]
        if (segment === undefined) continue
        let bytes = segment.parts.length === 1 ? (segment.parts[0] as Buffer) : Buffer.concat(segment.parts, segment.bytes)
        // Only the last segment can be clipped mid-character by the cap.
        if (outputLimit && index === pending.length - 1) {
          const drop = incompleteUtf8Tail(bytes)
          if (drop > 0) bytes = bytes.subarray(0, bytes.length - drop)
        }
        const decoded = decodeRun(bytes)
        segments.push({
          stream: segment.stream,
          text: decoded.text,
          bytes: bytes.byteLength,
          binary: decoded.binary,
        })
      }
      const join = (stream: 'stdout' | 'stderr'): string =>
        segments
          .filter((segment) => segment.stream === stream)
          .map((segment) => segment.text)
          .join('')
      // Sweep the group: a grandchild left behind by the leader must not keep
      // running after the call returns (best effort; ESRCH is ignored). On
      // Windows the leader is gone by now, which is why the deadline has to kill
      // the tree while it can still be found.
      signalGroupOf(child, 'SIGKILL')
      releasePipes()
      settle({
        code: exitStatus.code,
        signal: exitStatus.signal,
        stdout: join('stdout'),
        stderr: join('stderr'),
        truncated: outputLimit,
        timedOut,
        outputLimit,
        maxOutputBytes,
        segments,
        durationMs: Date.now() - started,
        ...(cancelled ? { cancelled: true } : {}),
      })
    }

    /**
     * Arm the drain window: the last thing a held pipe may do is deliver bytes.
     *
     * Re-armed by the data path, so a tail already in the pipe is read in full
     * and only silence ends it — within the one budget a run that has already
     * exited may spend on somebody else's pipe.
     */
    const armDrain = (): void => {
      if (drainDeadline === 0) drainDeadline = Date.now() + POST_EXIT_DRAIN_MAX_MS
      if (drainTimer !== undefined) clearTimeout(drainTimer)
      const window = Math.min(POST_EXIT_DRAIN_MS, drainDeadline - Date.now())
      drainTimer = setTimeout(() => {
        drainTimer = undefined
        finish()
      }, Math.max(0, window))
      // The held pipe keeps the event loop alive by itself; this window must not
      // add a reason for the host to stay up once the run is over.
      drainTimer.unref?.()
    }

    /**
     * The exit is in: finish now if the pipes are closed, else after the drain.
     *
     * `close` is not the event to wait for. It fires only once every stdio
     * stream has closed, and a grandchild that inherited the pipes keeps them
     * open after its parent is gone — the deadline then has nothing left to
     * signal and the call never settles, which is how a hook with
     * `onError: "deny"` became a five-minute hang instead of a denial.
     */
    const finishAfterExit = (): void => {
      if (settled || exitStatus === undefined) return
      if (openPipes === 0) {
        finish()
        return
      }
      armDrain()
    }

    /** A pipe closed: with the exit known and no pipe left, the result is due. */
    const onPipeClosed = (): void => {
      openPipes -= 1
      if (openPipes > 0) return
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer)
        drainTimer = undefined
      }
      finish()
    }

    // Owned from the moment it has a pid: a host shutdown reaps this child the
    // same way a deadline does, and a cancel reaps it by owner. `exit` is where
    // the entry leaves the registries — it is the fact the run ends on, unlike
    // `close`, which a grandchild can hold off forever. An `error` before spawn
    // is the other way out.
    const pid = child.pid
    const owner = options.owner
    if (pid !== undefined) registerRunProcess(child, pid, owner)
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      exitStatus = { code, signal: signal ?? null }
      unregisterRunProcess(child, pid, owner)
      finishAfterExit()
    })
    child.on('error', () => {
      unregisterRunProcess(child, pid, owner)
    })

    /**
     * Abort: ask the tree to stop, then insist after the same grace a deadline
     * gets, and let the exit settle with `cancelled: true`.
     */
    function onAbort(): void {
      // The exit is the end of the run: an abort landing during the drain
      // changes nothing about a child that already finished.
      if (closed || cancelled || exitStatus !== undefined) return
      cancelled = true
      stopTree()
    }

    /** Keep at most the remaining shared budget; drain (and drop) past it. */
    const collect = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      if (settled || outputLimit) return
      // Bytes that arrive after the exit re-arm the drain: a tail already in the
      // pipe may take longer than one window, as long as it keeps coming.
      if (exitStatus !== undefined && openPipes > 0) armDrain()
      const remaining = maxOutputBytes - keptBytes
      if (chunk.byteLength > remaining) {
        if (remaining > 0) {
          append(stream, chunk.subarray(0, remaining))
          keptBytes += remaining
        }
        // The child keeps running so its real status survives; the rest of its
        // output is read and discarded rather than silently killing it.
        outputLimit = true
        return
      }
      append(stream, chunk)
      keptBytes += chunk.byteLength
    }

    /** Merge adjacent chunks of the same stream, preserving overall order. */
    const append = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      if (chunk.byteLength === 0) return
      const last = pending[pending.length - 1]
      if (last !== undefined && last.stream === stream) {
        last.parts.push(chunk)
        last.bytes += chunk.byteLength
        return
      }
      pending.push({ stream, parts: [chunk], bytes: chunk.byteLength })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      collect('stdout', chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      collect('stderr', chunk)
    })
    // stdout and stderr are pipes here, and each one's `close` is a fact about
    // the handles this call holds — handles a grandchild may share, which is why
    // the exit, not this event, is what the result is built on.
    for (const pipe of [child.stdout, child.stderr]) {
      if (pipe === null) continue
      openPipes += 1
      pipe.on('close', onPipeClosed)
    }

    if (options.stdin !== undefined) {
      // A child that exits without reading closes the pipe under us; EPIPE is
      // expected, not a run failure.
      child.stdin?.on('error', () => {})
      child.stdin?.end(options.stdin)
    }

    child.on('error', (error: NodeJS.ErrnoException) => {
      const pathValue = options.env['PATH'] ?? ''
      let detail = error.message.length > 0 ? error.message : String(error)
      if (error.code === 'ENOENT') {
        const spaced = /\s/.test(command)
          ? ` "${command}" contains a space, but a command is one executable name, not a shell line — pass arguments in "args".`
          : ''
        detail =
          `ENOENT — no executable named "${command}" was found on PATH (${pathValue || 'empty'}).` +
          spaced +
          ` Check the name with \`which ${command}\`, or pass an absolute path.`
      }
      fail(new Error(`process.run could not spawn "${command}": ${detail}`))
    })

    timer = setTimeout(() => {
      // The child already exited: the run ended inside its deadline, and the
      // only thing left is the drain, which the exit path owns.
      if (exitStatus !== undefined) return
      timedOut = true
      // Ask the tree to stop, then insist: a child that traps the graceful
      // signal must not be able to outlive the deadline, and on Windows the
      // force stage is the only thing that reaches a grandchild at all.
      stopTree()
    }, options.timeoutMs)
    // The child keeps the event loop alive; the timer must not outlive it.
    timer.unref?.()
  })
}
