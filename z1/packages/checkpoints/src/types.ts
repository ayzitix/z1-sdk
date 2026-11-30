/**
 * The vocabulary of a checkpoint: what one records, what a rewind decides, and
 * the caps both are held to.
 *
 * The shapes here are the whole contract between the decorator that captures,
 * the store that persists, and the console that prints — so a field exists
 * only because a surface reads it:
 *
 * - `before` is what a rewind writes back; `after` is the only thing that can
 *   answer "did a person edit this since?" (§A.5). Without `after`, deleting a
 *   file the call created is a coin flip and a hand edit cannot be detected.
 * - `blob` is a content digest, never content. A checkpoint that held text
 *   could not restore a file `write` deliberately replaced as binary.
 * - the caps are exported constants because the tests assert the exact
 *   sentences the model is told, and a test that hard-codes `16777216` would
 *   agree with itself rather than with the store.
 *
 * `tool mutation completeness` is deliberately *not* a type here: the host
 * learns paths from `ToolService.mutations` (`@z1/runtime`), and a tool that
 * declares nothing simply is not checkpointed (§A.3).
 *
 * @module @z1/checkpoints/types
 */

import type { ToolMutation } from '@z1/runtime'

/**
 * Schema of `index.json` and of every `manifest.json`. A store written by a
 * newer build is refused rather than guessed (§B.9).
 */
export const CHECKPOINT_SCHEMA_VERSION = 1

/** Session directory used when a capture has no session, or one that sanitises away. */
export const LOCAL_SESSION = 'local'

/** Largest before-image the store will copy for one path (16x the tools' read cap). */
export const MAX_CAPTURE_BYTES = 16 * 1024 * 1024

/** Most paths one call may checkpoint; `apply_patch` is the only multi-file tool. */
export const MAX_FILES_PER_CALL = 32

/** Most bytes one call may copy in total. */
export const MAX_CALL_BYTES = 64 * 1024 * 1024

/** A capture past this is abandoned, not waited on (§A.8.3). */
export const CAPTURE_BUDGET_MS = 10_000

/** How long a store mutation waits for `index.lock`. */
export const LOCK_WAIT_MS = 2_000

/** Age after which a lock is assumed abandoned. */
export const LOCK_STALE_MS = 10_000

/** Retry interval while waiting for the lock. */
export const LOCK_RETRY_MS = 20

/** A `tmp/` directory older than this is a leftover from a crashed capture. */
export const STALE_TMP_MS = 60_000

/** Retention: checkpoints kept per session. */
export const MAX_CHECKPOINTS_PER_SESSION = 20

/** Retention: checkpoints kept in one workspace. */
export const MAX_CHECKPOINTS_TOTAL = 100

/** Retention: live blob bytes kept in one store. */
export const STORE_MAX_BYTES = 256 * 1024 * 1024

/** Retention never goes below this, so an undo always exists. */
export const KEEP_AT_LEAST = 5

/** An index entry over this size is refused: 200 paths is not a checkpoint. */
export const MAX_INDEX_ENTRY_BYTES = 4096

/** File name of the per-user HMAC key (§B.8). */
export const KEY_FILE_NAME = 'checkpoint.key'

/** Environment override for the key path — tests only. */
export const KEY_PATH_ENV = 'Z1_CHECKPOINT_KEY'

// ---------------------------------------------------------------------------
// What kind of file a path was
// ---------------------------------------------------------------------------

/** A regular file: digest when it was copied, size and mode always. */
export interface FileStateFile {
	kind: 'file'
	/** Absent for an entry-only record (over the capture cap, guarded by size and mtime). */
	sha256?: string
	size: number
	/** Four-digit octal word, as `stat()` reports it; advisory on Windows. */
	mode: string
	mtimeMs: number
}

/** Nothing was there. Rewinding deletes what the call created. */
export interface FileStateAbsent {
	kind: 'absent'
}

/** A symbolic link, recorded but never recreated (`EPERM` without Developer Mode, §E.4). */
export interface FileStateSymlink {
	kind: 'symlink'
	target: string
}

/** The finalise could not read the path back, so the entry is not optimistically restorable. */
export interface FileStateUnknown {
	kind: 'unknown'
}

export type FileState = FileStateFile | FileStateAbsent | FileStateSymlink | FileStateUnknown

// ---------------------------------------------------------------------------
// A checkpoint on disk
// ---------------------------------------------------------------------------

/** The operation a declared mutation performs. `opaque` names no path (§A.4). */
export type MutationOp = 'write' | 'mkdir' | 'remove' | 'move' | 'opaque'

/**
 * - `open` — written, call still running (or it died): restorable, but its
 *   deletions cannot be verified.
 * - `committed` — the call returned and changed something.
 * - `unchanged` — the call returned and the bytes are identical: no information.
 * - `failed` — finalise could not record the after-image.
 * - `undo` — a rewind applied this entry.
 * - `unreadable` — the manifest does not parse, verify, or is newer (§B.9).
 */
export type CheckpointState = 'open' | 'committed' | 'unchanged' | 'failed' | 'undo'

/** Internal or file-level reason a path was not fully checkpointed. */
export type CapturedNote =
	| 'entry-only'
	| 'too-big'
	| 'too-many-files'
	| 'path-too-long'
	| 'opaque'
	| 'move-overwrite'
	| 'symlink'
	| 'forbidden'

/** One path a mutating call declared, with both images. */
export interface CapturedPath {
	/** Workspace-relative POSIX path; absolute paths exist only inside a call. */
	path: string
	op: MutationOp
	/** Destination, for `op: 'move'`. */
	to?: string
	before: FileState
	/** `null` while the checkpoint is `open`. */
	after: FileState | null
	/** Digest the before-image was stored under, or `null` when nothing was copied. */
	blob: string | null
	note?: CapturedNote
	/** Human detail for `note`, e.g. the size and the cap that refused it. */
	detail?: string
}

/** `<session>/<n>/manifest.json`, signed beside itself as `manifest.sig`. */
export interface CheckpointManifest {
	schemaVersion: number
	n: number
	session: string
	runId: string
	owner: string
	turn: number
	tool: string
	at: string
	state: CheckpointState
	files: CapturedPath[]
	notes: string[]
}

// ---------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------

/** One checkpoint, as the listing sees it: no manifest is read to print a row. */
export interface CheckpointEntry {
	kind: 'checkpoint'
	n: number
	session: string
	runId: string
	owner: string
	turn: number
	tool: string
	at: string
	state: CheckpointState
	files: number
	bytes: number
	paths: string[]
	skipped: number
	notes: string[]
	/** The manifest or its signature failed; visible as such, never silently trusted. */
	unverified?: boolean
	/** The manifest could not be parsed at all (§B.9). */
	unreadable?: boolean
}

/** One applied rewind, so "undo again" targets the next-older checkpoint. */
export interface RewindEntry {
	kind: 'rewind'
	n: number
	session: string
	at: string
	/** `[lowest, highest]` checkpoint numbers the rewind applied. */
	range: [number, number]
	restored: number
	deleted: number
	skipped: number
	forced: number
}

export type IndexEntry = CheckpointEntry | RewindEntry

/** `index.json`, signed beside itself as `index.sig`. */
export interface CheckpointIndex {
	schemaVersion: number
	workspace: string
	createdAt: string
	updatedAt: string
	/** The number the next checkpoint gets; only ever grows. */
	next: number
	/** Live blob bytes. */
	bytes: number
	entries: IndexEntry[]
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

/** What the decorator hands the store before it dispatches a mutating call. */
export interface CaptureInput {
	tool: string
	mutations: readonly ToolMutation[]
	session?: string
	runId?: string
	owner?: string
	turn?: number
}

/**
 * The answer to a capture. `notes` are the model-facing §A.7 lines already
 * formatted (`<what> · <consequence>`); an empty list means nothing was lost.
 */
export interface CaptureReceipt {
	/** The allocated number, or `undefined` when no entry was written. */
	n: number | undefined
	state: 'open' | 'skipped'
	captured: number
	skipped: number
	notes: string[]
	/** Why the store refused, when it did; the call still proceeds (§A.8). */
	reason?: string
}

// ---------------------------------------------------------------------------
// Rewind
// ---------------------------------------------------------------------------

/** `default` refuses a modified file; `keep-modified` skips it; `force` overwrites it. */
export type RewindMode = 'default' | 'keep-modified' | 'force'

/**
 * How one path was judged (§C.2). Only `safe`, `unchanged` and `interrupted`
 * are applicable without a flag; `not-restorable` and `forbidden` are never.
 */
export type RewindVerdict =
	| 'unchanged'
	| 'safe'
	| 'modified'
	| 'unverifiable'
	| 'not-restorable'
	| 'opaque'
	| 'forbidden'
	| 'interrupted'

/** What the apply phase will do to one path. */
export type RewindAction = 'restore' | 'delete' | 'mkdir' | 'rmdir' | 'rename' | 'none'

/** One path of a plan. */
export interface RewindRow {
	path: string
	action: RewindAction
	verdict: RewindVerdict
	/** The checkpoint whose before-image is restored. */
	entry: number
	/** Why it is not applicable, in the words a surface prints. */
	reason?: string
	/** Digest the guard used, for a `modified` row with both digests. */
	current?: string
	expected?: string
	/** For a `rename` row: the destination being moved back. */
	from?: string
	/** `digest` for a copied file, `size-and-mtime` for an entry-only record. */
	guard?: 'digest' | 'size-and-mtime'
	/** `true` when the mode forced an otherwise-refused row. */
	forced?: boolean
	/** `true` when the mode skipped an otherwise-refused row. */
	skipped?: boolean
	/** The recorded blob the restore writes, so an apply needs no second read. */
	blob?: string | null
	/** Size, mode and mtime of the recorded before-image. */
	size?: number
	mode?: string
	mtimeMs?: number
}

/** A refusal every surface prints identically (§C.6). */
export interface RewindRefusal {
	code: string
	/** The whole first line, e.g. `rewind · checkpoints 9–7 · nothing was changed`. */
	message: string
	/** The sentences below it: what to do next. */
	hints: string[]
}

/** What `planRewind` returns: it writes nothing, so every surface can print it first. */
export interface RewindPlan {
	ok: boolean
	/** The requested checkpoint (`n`), and the highest one applied. */
	from: number
	to: number
	mode: RewindMode
	/** Session ids the range touches, the requested one first. */
	sessions: string[]
	/** `[n, ...]` in apply order: highest first, a suffix undo. */
	entries: number[]
	rows: RewindRow[]
	/** Applicable now: `safe`, `unchanged`, `interrupted`, plus mode-forced rows. */
	safe: RewindRow[]
	/** Blocking rows, each with the reason it blocks. */
	unsafe: RewindRow[]
	/** `opaque` rows: a shell call inside the range named no path. */
	ignored: RewindRow[]
	refusal?: RewindRefusal
}

/** What an apply (or a dry run) did. */
export interface RewindReport {
	ok: boolean
	plan: RewindPlan
	restored: string[]
	deleted: string[]
	renamed: string[]
	unchanged: string[]
	/** Rows left alone because of `--keep-modified` or a symlink. */
	skipped: { path: string; reason: string }[]
	forced: string[]
	dryRun: boolean
	refusal?: RewindRefusal
}

/** What `prune` did, so the listing can explain a disappeared checkpoint. */
export interface PruneReport {
	evicted: number
	unchanged: number
	overCap: number
	remaining: number
	bytes: number
	notes: string[]
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type CheckpointErrorCode =
	| 'E_CHECKPOINT_NEWER'
	| 'E_CHECKPOINT_UNREADABLE'
	| 'E_INDEX_ENTRY'
	| 'E_BLOB'
	| 'E_VERIFY'
	| 'E_LOCK'
	| 'E_KEY'
	| 'E_NOT_ABSOLUTE'
	| 'E_FORBIDDEN'
	| 'E_MODIFIED'
	| 'E_USAGE'

/** Every refusal the store raises carries one of these codes and one sentence. */
export class CheckpointError extends Error {
	readonly code: CheckpointErrorCode

	constructor(code: CheckpointErrorCode, message: string) {
		super(message)
		this.name = 'CheckpointError'
		this.code = code
	}
}
