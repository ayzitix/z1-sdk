/**
 * Where the store lives, and which paths may enter it.
 *
 * Every path is derived from the workspace the store was created with — never
 * from the process's working directory. A packaged `z1.exe` is launched from a shortcut, from
 * Explorer or from another directory, so the working directory belongs to the
 * launcher and not to the project (§E.2). For the same reason a relative
 * workspace is refused instead of resolved: resolving it would reintroduce the
 * dependency this module exists to remove.
 *
 * Containment follows `z1-tools/lib/paths.js` — real path of the nearest
 * existing parent, workspace or below, case-folded on `win32`, and no `:` in a
 * basename (an NTFS alternate data stream is not a file this store can
 * restore). The *implementation* differs on purpose: this code runs in the
 * host process, so it uses `fs/promises` directly instead of a broker and a
 * helper child (§A.2). A helper child is exactly what a Node SEA cannot run.
 *
 * @module @z1/checkpoints/paths
 */

import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { CheckpointError } from './types.js'

/** The directory under the workspace that holds every other z1 artefact. */
export const STATE_DIR = '.z1'

/** The store itself, under the state directory. */
export const STORE_DIR = 'checkpoints'

/** Owner marker of a session store (`@z1/session/paths`); never checkpointed. */
export const SESSION_MARKER = '.z1-sessions'

/** The session folder name the tools treat as z1's own state. */
export const SESSION_DIR = 'z1'

/** Where the pieces of the store live, all derived from one absolute workspace. */
export interface StorePaths {
	workspace: string
	root: string
	index: string
	indexSignature: string
	lock: string
	blobs: string
	tmp: string
}

/**
 * The store's own paths for a workspace.
 *
 * Refuses a relative workspace with `E_NOT_ABSOLUTE`: the message is the one
 * §B.1 specifies, because it is printed verbatim by `z1 checkpoints list`.
 */
export function storePaths(workspace: string): StorePaths {
	if (!isAbsolute(workspace)) {
		throw new CheckpointError('E_NOT_ABSOLUTE', 'checkpoint store: the workspace path is not absolute')
	}
	const root = join(workspace, STATE_DIR, STORE_DIR)
	return {
		workspace,
		root,
		index: join(root, 'index.json'),
		indexSignature: join(root, 'index.sig'),
		lock: join(root, 'index.lock'),
		blobs: join(root, 'blobs'),
		tmp: join(root, 'tmp'),
	}
}

/** `blobs/<aa>/<sha256>` — the first two hex characters shard the directory. */
export function blobPath(paths: StorePaths, sha256: string): string {
	return join(paths.blobs, sha256.slice(0, 2), sha256)
}

/**
 * A session id as a directory name: `[A-Za-z0-9._-]{1,64}`, or `local` when
 * nothing usable is left. A missing session is `local` rather than an error
 * because `z1 rewind` must work in a workspace that never opened a chat.
 */
export function sessionDirectory(id: string | undefined): string {
	if (id === undefined) return 'local'
	const cleaned = id.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64)
	return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'local' : cleaned
}

/** Case-folded comparison on Windows, exact elsewhere. */
export function samePath(left: string, right: string): boolean {
	return process.platform === 'win32'
		? left.toLowerCase() === right.toLowerCase()
		: left === right
}

/** Is `target` the workspace itself or below it? Purely lexical. */
export function insideWorkspace(workspace: string, target: string): boolean {
	const rel = relative(workspace, target)
	if (rel === '') return true
	if (isAbsolute(rel)) return false
	return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(`..${'/'}`)
}

/** A workspace-relative POSIX path, which is what every manifest stores. */
export function toStorePath(workspace: string, target: string): string {
	const rel = relative(workspace, target)
	return rel.split(sep).join('/')
}

/** Does this directory carry z1's session-store marker? */
export async function isSessionStore(directory: string): Promise<boolean> {
	try {
		const info = await stat(join(directory, SESSION_MARKER))
		return info.isFile()
	} catch {
		return false
	}
}

/**
 * z1's own state, which no checkpoint may record and no rewind may write
 * (§C.3 item 2): `.z1/` holds the journal, the plan and this store, and a
 * `<workspace>/z1` carrying `.z1-sessions` holds the transcripts.
 *
 * Returns the sentence a surface prints, or `undefined` when the path is
 * ordinary project content.
 */
export async function ownStateReason(
	paths: StorePaths,
	target: string,
): Promise<string | undefined> {
	if (insideWorkspace(join(paths.workspace, STATE_DIR), target)) {
		return "is under .z1/ · z1's own state is never checkpointed"
	}
	const sessions = join(paths.workspace, SESSION_DIR)
	if (insideWorkspace(sessions, target) && (await isSessionStore(sessions))) {
		return "is in the z1 session store · z1's own state is never checkpointed"
	}
	return undefined
}

/** A resolved target, absolute for the call and relative for the manifest. */
export interface ResolvedTarget {
	/** Absolute path, only ever used while a capture or a rewind is in flight. */
	absolute: string
	/** Workspace-relative POSIX path, as the manifest stores it. */
	relative: string
}

/**
 * Resolve one declared path and contain it.
 *
 * The real path of the *parent* is taken so a symlinked directory leading out
 * of the workspace is refused before anything is read, while the last
 * component stays as written: a missing file (the create case) and a symlink
 * entry are both legitimate targets, and following the final link would make
 * `write`'s "does not exist yet" unobservable.
 *
 * A target that cannot be addressed at all (`ENAMETOOLONG`, `EINVAL`) is
 * reported with `E_TOO_LONG` so the capture records `path-too-long` instead of
 * failing the call (§E.3).
 */
export async function resolveTarget(paths: StorePaths, raw: string): Promise<ResolvedTarget> {
	if (typeof raw !== 'string' || raw.trim() === '') {
		throw new CheckpointError('E_USAGE', 'checkpoint: a declared path must be a non-empty string')
	}
	if (process.platform === 'win32' && basename(raw).includes(':')) {
		throw new CheckpointError(
			'E_FORBIDDEN',
			`${raw} names an alternate data stream · this store can only record files`,
		)
	}
	const absolute = isAbsolute(raw) ? resolve(raw) : resolve(paths.workspace, raw)
	const parent = dirname(absolute)
	let realParent: string
	try {
		realParent = await realpath(parent)
	} catch {
		// A parent that does not exist yet is the create case: contain the
		// lexical parent, which was already resolved against the workspace.
		realParent = parent
	}
	if (!insideWorkspace(paths.workspace, realParent)) {
		throw new CheckpointError('E_FORBIDDEN', `${raw} is outside the workspace`)
	}
	const contained = join(realParent, basename(absolute))
	if (!insideWorkspace(paths.workspace, contained)) {
		throw new CheckpointError('E_FORBIDDEN', `${raw} is outside the workspace`)
	}
	return { absolute: contained, relative: toStorePath(paths.workspace, contained) }
}

/** `stat()`'s mode as the four-digit octal word the manifests store. */
export function modeWord(mode: number): string {
	return (mode & 0o7777).toString(8).padStart(4, '0')
}

/** Does this path exist? `false` for `ENOENT`, thrown for anything else. */
export async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path)
		return true
	} catch {
		return false
	}
}

/**
 * Filesystem errors that mean "this path cannot be addressed here", which the
 * capture records as `path-too-long` instead of failing (§E.3).
 */
export function isUnaddressable(error: unknown): boolean {
	const code = (error as { code?: string } | undefined)?.code
	return code === 'ENAMETOOLONG' || code === 'EINVAL' || code === 'ELOOP'
}
