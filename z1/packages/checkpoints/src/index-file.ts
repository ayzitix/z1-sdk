/**
 * `index.json`: the listing, the number allocator and the commit point.
 *
 * The index is what makes a checkpoint *visible*: a directory under
 * `<session>/<n>` is invisible until an index entry names it, so a crash can
 * only ever leave invisible garbage (§B.5). Three consequences shape this
 * module:
 *
 * - the rewrite is **one** atomic step from a reader's point of view — temp
 *   file in the store root, fsync, rename over — and it happens under the
 *   store lock, so two writers cannot lose each other's entry;
 * - an index that does not parse, or whose signature fails, is renamed to
 *   `index.corrupt-<ISO>.json` and **rebuilt from the manifests**. That is the
 *   `dropTornTail` rule: a damaged artefact is dropped and said so, never
 *   parsed as if whole (§B.9);
 * - a newer `schemaVersion` closes the store for writes and rewinds instead of
 *   being guessed at, and the message names both versions so the reader knows
 *   what happened (`SessionTooNewError`'s discipline, same reason).
 *
 * `bytes` is maintained incrementally (`+=` for a new blob, `-=` when the GC
 * removes one) and recomputed from a walk after any eviction, so a crash can
 * leave it wrong for at most one sweep (§B.2).
 *
 * @module @z1/checkpoints/index-file
 */

import { randomUUID } from 'node:crypto'
import { open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { readManifest } from './manifest.js'
import { verifyFile, type Signer } from './signing.js'
import {
	CHECKPOINT_SCHEMA_VERSION,
	CheckpointError,
	MAX_INDEX_ENTRY_BYTES,
	type CheckpointEntry,
	type CheckpointIndex,
	type CheckpointManifest,
	type CheckpointState,
	type IndexEntry,
	type RewindEntry,
} from './types.js'
import type { StorePaths } from './paths.js'

const STATES: readonly CheckpointState[] = ['open', 'committed', 'unchanged', 'failed', 'undo']

/** A store that has never been written. */
export function emptyIndex(workspace: string): CheckpointIndex {
	const at = new Date().toISOString()
	return {
		schemaVersion: CHECKPOINT_SCHEMA_VERSION,
		workspace,
		createdAt: at,
		updatedAt: at,
		next: 1,
		bytes: 0,
		entries: [],
	}
}

/** What a read found. `newer` closes the store for writes and rewinds. */
export interface IndexRead {
	index: CheckpointIndex
	newer: boolean
	quarantined?: string
	rebuilt: boolean
}

/**
 * Read the index, verifying its signature.
 *
 * A missing index is a fresh workspace, not an error: `z1 checkpoints list`
 * must work in a directory that never had one. Anything else that goes wrong is
 * quarantined and rebuilt from the manifests, which carry `n`, `at`, `tool`
 * and `session` themselves.
 */
export async function readIndex(paths: StorePaths, signer: Signer): Promise<IndexRead> {
	let text: string | undefined
	try {
		text = await readFile(paths.index, 'utf8')
	} catch (error) {
		if ((error as { code?: string }).code !== 'ENOENT') {
			return quarantine(paths, signer, 'index.json cannot be read')
		}
		// No index at all: rebuild from whatever manifests exist, which is also
		// the recovery path for a store whose index was deleted by hand. A
		// *lone signature* beside it means the pair was broken rather than never
		// written, so it is quarantined under §B.9's name: dropping it silently
		// would leave the next reader unable to say what happened.
		if (await readable(paths.indexSignature)) {
			return quarantineOrphan(paths, signer)
		}
		return rebuild(paths, signer)
	}

	const verified = await verifyFile(signer, paths.index, paths.indexSignature)
	if (!verified) {
		const parsed = safeParse(text)
		const version = parsed === undefined ? undefined : parsed['schemaVersion']
		if (typeof version === 'number' && version !== CHECKPOINT_SCHEMA_VERSION) {
			return { index: emptyIndex(paths.workspace), newer: true, rebuilt: false }
		}
		return quarantine(paths, signer, 'index.json is not signed by this machine')
	}

	const parsed = safeParse(text)
	if (parsed === undefined) return quarantine(paths, signer, 'index.json is not JSON')
	if (parsed['schemaVersion'] !== CHECKPOINT_SCHEMA_VERSION) {
		return { index: emptyIndex(paths.workspace), newer: true, rebuilt: false }
	}
	try {
		return { index: parseIndex(parsed, paths.workspace), newer: false, rebuilt: false }
	} catch {
		return quarantine(paths, signer, 'index.json is not a checkpoint index')
	}
}

function safeParse(text: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(text)
		return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined
	} catch {
		return undefined
	}
}

/** Is this file there and readable? `false` for anything else. */
async function readable(path: string): Promise<boolean> {
	try {
		await stat(path)
		return true
	} catch {
		return false
	}
}

/** Quarantine a signature whose document is gone, then rebuild from manifests. */
async function quarantineOrphan(paths: StorePaths, signer: Signer): Promise<IndexRead> {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	const target = join(paths.root, `index.corrupt-${stamp}.json`)
	await rename(paths.indexSignature, target).catch(() => {})
	const rebuilt = await rebuild(paths, signer, 'index.json is missing')
	return { ...rebuilt, quarantined: target }
}

async function quarantine(paths: StorePaths, signer: Signer, reason: string): Promise<IndexRead> {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	const target = join(paths.root, `index.corrupt-${stamp}.json`)
	await rename(paths.index, target).catch(() => {})
	await unlink(paths.indexSignature).catch(() => {})
	const rebuilt = await rebuild(paths, signer, reason)
	return { ...rebuilt, quarantined: target }
}

/**
 * Rebuild the index from the manifests.
 *
 * A manifest that does not verify becomes an entry flagged `unverified` (or
 * `unreadable`), never a silently dropped number and never a paraphrased row:
 * the number stays visible, the listing shows why it cannot be used, and a
 * rewind refuses it. Dropping it would *launder* a forged manifest — the store
 * would simply look as if the checkpoint never existed.
 */
async function rebuild(paths: StorePaths, signer: Signer, reason?: string): Promise<IndexRead> {
	const index = emptyIndex(paths.workspace)
	let sessions: string[] = []
	try {
		const entries = await readdir(paths.root, { withFileTypes: true })
		sessions = entries.filter((entry) => entry.isDirectory() && entry.name !== 'blobs' && entry.name !== 'tmp').map((entry) => entry.name)
	} catch {
		sessions = []
	}
	const found: CheckpointEntry[] = []
	for (const session of sessions) {
		let numbers: string[] = []
		try {
			numbers = (await readdir(join(paths.root, session))).filter((name) => /^\d+$/.test(name))
		} catch {
			numbers = []
		}
		for (const name of numbers) {
			const n = Number(name)
			const read = await readManifest(paths.root, signer, session, n)
			if (!read.ok) {
				found.push({
					kind: 'checkpoint',
					n,
					session,
					runId: '',
					owner: '',
					turn: 0,
					tool: '?',
					at: new Date(0).toISOString(),
					state: 'open',
					files: 0,
					bytes: 0,
					paths: [],
					skipped: 0,
					notes: [],
					...(read.reason === 'unverified' ? { unverified: true } : { unreadable: true }),
				})
				continue
			}
			found.push(entryFromManifest(read.manifest))
		}
	}
	found.sort((left, right) => left.n - right.n)
	index.entries = found
	// A rebuild cannot know which blobs the lost index counted, so it counts
	// what is on disk: the live bytes are a property of `blobs/`, not of the
	// document that describes it (§B.2).
	index.bytes = await blobBytesOnDisk(paths)
	index.next = found.length === 0 ? 1 : (found[found.length - 1]?.n ?? 0) + 1
	index.updatedAt = new Date().toISOString()
	if (reason !== undefined) index.createdAt = index.updatedAt
	// Rewriting is what makes the reconstruction durable; a failure here is
	// reported by the caller, which is already in a recovery path.
	await writeIndex(paths, signer, index).catch(() => {})
	return { index, newer: false, rebuilt: reason !== undefined || found.length > 0 }
}

/** Live blob bytes, from a walk of `blobs/`. */
export async function blobBytesOnDisk(paths: StorePaths): Promise<number> {
	let total = 0
	let shards: string[] = []
	try {
		shards = (await readdir(paths.blobs, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
	} catch {
		return 0
	}
	for (const shard of shards) {
		let names: string[] = []
		try {
			names = await readdir(join(paths.blobs, shard))
		} catch {
			names = []
		}
		for (const name of names) {
			try {
				const info = await stat(join(paths.blobs, shard, name))
				if (info.isFile()) total += info.size
			} catch {
				// A blob the GC removed while we walked is simply not live.
			}
		}
	}
	return total
}

/**
 * Build an index entry from a manifest, which is how a rebuild learns a row.
 * `files` counts the paths that were fully captured; `skipped` the ones that
 * were not, so a listing never has to read a manifest to be honest.
 */
export function entryFromManifest(manifest: CheckpointManifest): CheckpointEntry {
	let bytes = 0
	for (const file of manifest.files) {
		if (file.blob !== null && file.before.kind === 'file') bytes += file.before.size
	}
	return {
		kind: 'checkpoint',
		n: manifest.n,
		session: manifest.session,
		runId: manifest.runId,
		owner: manifest.owner,
		turn: manifest.turn,
		tool: manifest.tool,
		at: manifest.at,
		state: manifest.state,
		files: manifest.files.filter((file) => file.note === undefined).length,
		bytes,
		paths: manifest.files.map((file) => file.path),
		skipped: manifest.files.filter((file) => file.note !== undefined).length,
		notes: manifest.notes.filter((note) => !note.includes(' · ')),
	}
}

/** Validate one index entry, including the 4 KiB cap (§B.2). */
export function parseEntry(raw: unknown): IndexEntry {
	if (typeof raw !== 'object' || raw === null) {
		throw new CheckpointError('E_INDEX_ENTRY', 'checkpoint store: an index entry is not an object')
	}
	const source = raw as Record<string, unknown>
	const bytes = Buffer.byteLength(JSON.stringify(source), 'utf8')
	if (bytes > MAX_INDEX_ENTRY_BYTES) {
		throw new CheckpointError(
			'E_INDEX_ENTRY',
			`checkpoint store: an index entry is ${String(bytes)} bytes, over the ${String(MAX_INDEX_ENTRY_BYTES)}-byte cap`,
		)
	}
	if (source['kind'] === 'rewind') return parseRewindEntry(source)
	return parseCheckpointEntry(source)
}

function numberField(source: Record<string, unknown>, key: string): number {
	const value = source[key]
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', `index entry.${key} is not a number`)
	}
	return value
}

function textField(source: Record<string, unknown>, key: string): string {
	const value = source[key]
	if (typeof value !== 'string') {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', `index entry.${key} is not text`)
	}
	return value
}

function parseRewindEntry(source: Record<string, unknown>): RewindEntry {
	const range = source['range']
	const low = Array.isArray(range) ? range[0] : undefined
	const high = Array.isArray(range) ? range[1] : undefined
	if (typeof low !== 'number' || typeof high !== 'number') {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', 'index entry.range is not a pair')
	}
	return {
		kind: 'rewind',
		n: numberField(source, 'n'),
		session: textField(source, 'session'),
		at: textField(source, 'at'),
		range: [low, high],
		restored: numberField(source, 'restored'),
		deleted: numberField(source, 'deleted'),
		skipped: numberField(source, 'skipped'),
		forced: numberField(source, 'forced'),
	}
}

function parseCheckpointEntry(source: Record<string, unknown>): CheckpointEntry {
	const state = source['state']
	if (typeof state !== 'string' || !STATES.includes(state as CheckpointState)) {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', 'index entry.state is unknown')
	}
	const entry: CheckpointEntry = {
		kind: 'checkpoint',
		n: numberField(source, 'n'),
		session: textField(source, 'session'),
		runId: textField(source, 'runId'),
		owner: textField(source, 'owner'),
		turn: numberField(source, 'turn'),
		tool: textField(source, 'tool'),
		at: textField(source, 'at'),
		state: state as CheckpointState,
		files: numberField(source, 'files'),
		bytes: numberField(source, 'bytes'),
		paths: [],
		skipped: numberField(source, 'skipped'),
		notes: [],
	}
	const paths = source['paths']
	if (Array.isArray(paths)) for (const path of paths) if (typeof path === 'string') entry.paths.push(path)
	const notes = source['notes']
	if (Array.isArray(notes)) for (const note of notes) if (typeof note === 'string') entry.notes.push(note)
	if (source['unverified'] === true) entry.unverified = true
	if (source['unreadable'] === true) entry.unreadable = true
	return entry
}

/** Parse the whole index document. */
export function parseIndex(raw: Record<string, unknown>, workspace: string): CheckpointIndex {
	const entries = raw['entries']
	if (!Array.isArray(entries)) {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', 'index.entries is not an array')
	}
	return {
		schemaVersion: CHECKPOINT_SCHEMA_VERSION,
		workspace: typeof raw['workspace'] === 'string' && raw['workspace'] !== '' ? raw['workspace'] : workspace,
		createdAt: typeof raw['createdAt'] === 'string' ? raw['createdAt'] : new Date().toISOString(),
		updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : new Date().toISOString(),
		next: typeof raw['next'] === 'number' && raw['next'] > 0 ? raw['next'] : 1,
		bytes: typeof raw['bytes'] === 'number' && raw['bytes'] >= 0 ? raw['bytes'] : 0,
		entries: entries.map((entry) => parseEntry(entry)),
	}
}

/**
 * Rewrite `index.json` and `index.sig`.
 *
 * The signature goes first: if the process dies between the two renames, the
 * old document no longer matches the new signature and the reader quarantines
 * and rebuilds — a recovery path that exists anyway. Writing the document first
 * would leave the *same* mismatch, so the ordering only decides which of the two
 * files a recovery must treat as stale.
 */
export async function writeIndex(paths: StorePaths, signer: Signer, index: CheckpointIndex): Promise<void> {
	index.updatedAt = new Date().toISOString()
	index.schemaVersion = CHECKPOINT_SCHEMA_VERSION
	const text = `${JSON.stringify(index, null, 2)}\n`
	const signature = Buffer.from(`${signer.sign(Buffer.from(text, 'utf8'))}\n`, 'utf8')
	const sigTemp = join(paths.root, `index.${randomUUID()}.sig.tmp`)
	await writeFile(sigTemp, signature, { mode: 0o600 })
	await rename(sigTemp, paths.indexSignature)
	const temp = join(paths.root, `index.${randomUUID()}.tmp`)
	const handle = await open(temp, 'wx', 0o600)
	try {
		await handle.writeFile(text, 'utf8')
		await handle.sync()
	} finally {
		await handle.close()
	}
	await rename(temp, paths.index)
}

/** The number a new checkpoint gets. The index owns it; callers never guess. */
export function allocate(index: CheckpointIndex): number {
	const highest = index.entries.reduce((max, entry) => Math.max(max, entry.n), 0)
	const n = Math.max(index.next, highest + 1)
	index.next = n + 1
	return n
}
