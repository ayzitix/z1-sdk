import type { DeclaredPort } from '@z1/module'

/**
 * Wire protocol between {@link ModuleWorker} and its child bootstrap.
 *
 * Messages are plain structured-clone values: an object with a discriminant
 * `t`, never a newline-delimited frame. Both sides treat everything they
 * receive as untrusted data and validate it with guards before use.
 */

export type WorkerLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** Exported node descriptor reported in the `ready` handshake. */
export interface WorkerNodeInfo {
  id: string
  version: string
  title: string
  category: string
  inputs: DeclaredPort[]
  outputs: DeclaredPort[]
}

/** Exported service descriptor reported in the `ready` handshake. */
export interface WorkerServiceInfo {
  id: string
}

/** One directory entry returned by the brokered `fs.list`. */
export interface FsListEntry {
  name: string
  /** Absolute path of the entry (`dir + "/" + name`). */
  path: string
  /** Directory entries report `symlink` without following the link. */
  type: 'file' | 'dir' | 'symlink'
  /** Byte size of a regular file; absent for directories and symlinks. */
  size?: number
}

/** Result of the brokered `fs.list` (single level, no recursion). */
export interface FsListResult {
  /** Absolute path of the listed directory. */
  path: string
  entries: FsListEntry[]
}

/**
 * Result of the brokered `fs.stat`.
 *
 * The type is read with `lstat`, so a symlink reports `symlink` even when its
 * target is a file or a directory; `size` and `mtimeMs` then describe the link
 * itself, never the target.
 */
export interface FsStatResult {
  /** Absolute path of the inspected entry. */
  path: string
  type: 'file' | 'dir' | 'symlink'
  /** Byte size as reported by `lstat`; a directory reports the platform's own value. */
  size: number
  /** Modification time in milliseconds since the epoch. */
  mtimeMs: number
}

/** Request accepted by the brokered `process.run` (never a shell string). */
export interface ProcessRunRequest {
  command: string
  args?: string[]
  /** Must be inside the granted `fs.read` patterns; defaults to the module dir. */
  cwd?: string
  /** Defaults to 30_000 ms, clamped to 300_000 ms. */
  timeoutMs?: number
  /** Shared stdout+stderr cap; defaults to 1 MiB, clamped to 5 MiB. */
  maxOutputBytes?: number
  /** Written to the child's stdin, which is then closed. Absent means no stdin. */
  stdin?: string
  /** Merged on top of the inherited allowlist (PATH, HOME, LANG, LC_*, TMPDIR, TZ, *_PROXY). */
  env?: Record<string, string>
}

/**
 * One run of output from a single stream.
 *
 * Segments preserve the order the process wrote in, so callers can render
 * interleaved stdout/stderr correctly instead of concatenating the streams.
 */
export interface ProcessRunOutputSegment {
  stream: 'stdout' | 'stderr'
  /** Decoded text; empty when the segment is binary. */
  text: string
  /** Bytes in the segment (after the output cap clipped the final segment). */
  bytes: number
  /** True when the segment holds NUL bytes or invalid UTF-8. */
  binary: boolean
}

/** Outcome of the brokered `process.run`. */
export interface ProcessRunResult {
  code: number | null
  signal: string | null
  /** All stdout text, in its own order (use `segments` for interleaving). */
  stdout: string
  stderr: string
  /** True when stdout+stderr hit `maxOutputBytes` (same as `outputLimit`). */
  truncated: boolean
  /** True when the tool's own timeout signalled the process group. */
  timedOut: boolean
  /** True when output exceeded the cap and the excess was discarded. */
  outputLimit: boolean
  /** Cap that applied to this run. */
  maxOutputBytes: number
  /** Output in the order it was written, one entry per contiguous stream run. */
  segments: ProcessRunOutputSegment[]
  durationMs: number
  /**
   * True when the caller's `signal` aborted and the group was signalled.
   *
   * Present only when it happened, so every existing result keeps its exact
   * shape. A cancelled run is not a failure and not a timeout: nobody decided
   * anything, the turn was interrupted.
   */
  cancelled?: boolean
}

/**
 * `artifacts.putFile`: store one image's bytes under their content hash.
 *
 * The module names a file and gets back a digest, a sniffed mime and the two
 * dimensions — never the bytes. That is the whole reason the read happens on
 * this side of the broker: the module decides *what* to store, the host decides
 * whether it may and performs the read.
 */
export interface ArtifactPutFileRequest {
  /** Absolute or workspace-relative; gated by the module's `fs.read` grant. */
  path?: string
  /**
   * Base64 of the bytes, for a caller that holds no file (a browser drop).
   * Refused together with `path`, and requires `name`. Gated by the same
   * `fs.read` grant as `path` — a module that may not read files may not use
   * the store at all.
   */
  data?: string
  /** Display name for a `data` upload; ignored with `path`, which has one. */
  name?: string
  /** Overrides the sniffed mime only when it agrees with the bytes; a lie is refused. */
  mime?: string
  /** Defaults to `MAX_IMAGE_BYTES`; clamped to it. */
  maxBytes?: number
}

/** What `artifacts.putFile` answers: everything a `MessagePart` needs but its name. */
export interface ArtifactPutFileResult {
  digest: string
  mime: string
  bytes: number
  width: number
  height: number
}

/**
 * Task lifecycle.
 *
 * `stopping` means a signal was sent, not that the process is dead. `exited`
 * and `killed` are only published once the child's stdout and stderr are
 * drained, so a poller that stops on them has the complete output. `orphaned`
 * is terminal and only the crash sweep writes it: the z1 that owned the task
 * died without an exit hook, so the group was killed and nobody can ever know
 * its real exit status.
 */
export type BackgroundTaskStatus = 'running' | 'stopping' | 'exited' | 'killed' | 'orphaned'

/** `background.start`: a child the host keeps running across capability calls. */
export interface BackgroundTaskStartRequest {
  command: string
  args?: string[]
  /** Must be inside the granted `fs.read` patterns; defaults to the workspace. */
  cwd?: string
  /** Merged on top of the inherited allowlist (PATH, HOME, LANG, LC_*, TMPDIR, TMP, TEMP, TZ, *_PROXY). */
  env?: Record<string, string>
}

/**
 * `background.output`: the head of the output at `cursor`.
 *
 * `cursor` and `limit` are **bytes** of `out.log`, absolute over the whole
 * stream — never characters, never file-relative. A character cursor cannot be
 * mapped to a file offset without decoding from the beginning, so every read of
 * a 4 MiB log would decode 4 MiB to serve 64 KiB.
 */
export interface BackgroundTaskReadRequest {
  id: string
  /** Absolute byte cursor returned by a previous call; defaults to 0. */
  cursor?: number
  /** Cap on the bytes returned, keeping the head of the range. */
  limit?: number
}

export interface BackgroundTaskSnapshot {
  id: string
  pid?: number
  command: string
  args: string[]
  /** Directory the child was spawned in, when the caller asked for one. */
  cwd?: string
  status: BackgroundTaskStatus
  exitCode: number | null
  signal: string | null
  /** Last signal this host sent; null when never killed. */
  killSignal: string | null
  startedAt: number
  endedAt: number | null
  /** Next cursor: the absolute byte offset after the bytes returned. */
  cursor: number
  /** Total bytes ever written (the absolute end of the stream). */
  size: number
  /** True while unread bytes remain after `cursor`. */
  more: boolean
  /** Bytes lost from the head of the stream by a compaction. */
  droppedBytes: number
  /** Text of `output.slice` decoded from `cursor`, never cut mid-character. */
  output: string
  /** True when the requested cursor predates the retained window. */
  truncated: boolean
  /** True once a compaction has thrown the earliest bytes away. */
  capped: boolean
  /** Where the stream lives; the console reads the same file. */
  logPath: string
  /** How far `background.output` has read, in bytes; the notice's unread count. */
  readCursor: number
  /**
   * Bytes the record claims but `out.log` no longer holds: a crash between an
   * append and the record write, or a hand-deleted log. Absent when zero, so a
   * healthy task's snapshot keeps its exact shape.
   */
  missingBytes?: number
}

export type WorkerToHost =
  | { t: 'ready'; nodes: WorkerNodeInfo[]; services: WorkerServiceInfo[] }
  | { t: 'fatal'; message: string }
  | {
      t: 'log'
      id: number
      nodeId: string
      level: WorkerLogLevel
      message: string
      data?: unknown
    }
  | { t: 'stream'; id: number; nodeId: string; port: string; chunk: unknown }
  | { t: 'call'; id: number; callId: number; method: string; args: unknown }
  | { t: 'delta'; callId: number; delta: unknown }
  | { t: 'result'; id: number; outputs: unknown }
  | { t: 'error'; id: number; message: string; stack?: string }
  /**
   * Acknowledgement that a cancelled execution unwound: the node returned or
   * threw with its signal already aborted and reported nothing. The host arms
   * a kill timer on cancel; this message disarms it, so one cancelled
   * execution never becomes the whole child's death.
   */
  | { t: 'cancelled'; id: number }
  | { t: 'service-result'; id: number; value: unknown }
  | { t: 'service-error'; id: number; message: string; stack?: string }
  | { t: 'service-delta'; id: number; delta: unknown }
  | { t: 'disposed' }

export type HostToWorker =
  | {
      t: 'execute'
      id: number
      nodeId: string
      config: unknown
      inputs: Record<string, unknown>
      seed: unknown
    }
  | { t: 'cancel'; id: number; reason: string }
  | { t: 'cancel-all'; reason: string }
  | { t: 'delta'; callId: number; delta: unknown }
  | { t: 'call-result'; callId: number; ok: true; value: unknown }
  | { t: 'call-result'; callId: number; ok: false; error: string }
  | {
      t: 'service-call'
      id: number
      serviceId: string
      /**
       * The method name, dispatched generically: `call`, `list`, `mutations`
       * (a tool's declared paths, `[name, args]` → `ToolMutation[]`) and every
       * other member a module exposes. Adding one is a module capability
       * change, not a protocol change — which is why a checkpoint costs no new
       * message type.
       */
      method: string
      args: unknown
      /** Run-scoped identity for approvals and cancellation. */
      context: { runId: string }
    }
  | { t: 'service-cancel'; id: number }
  /** Ask the child to dispose its service instances before it is killed. */
  | { t: 'dispose' }
