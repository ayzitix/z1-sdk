/**
 * The manifest: one checkpoint, read and written as a signed file.
 *
 * The manifest is the artefact that decides — the index only describes (§B.2,
 * §B.3). So a manifest is written to a temp file *inside its own directory*,
 * fsynced, then renamed over `manifest.json`, and the signature is written the
 * same way; a reader therefore sees either the previous complete manifest or
 * the next one, never half of either. That is what lets `finalize` rewrite a
 * whole checkpoint in place while a crash leaves a readable `open` entry
 * instead of a torn file.
 *
 * Everything read here is treated as hostile input: the JSON is validated
 * field by field, and a manifest that does not parse or verify is reported as
 * unreadable rather than repaired from a guess. That is the `dropTornTail`
 * rule — a damaged artefact is dropped and *reported*, never parsed as if
 * whole.
 *
 * @module @z1/checkpoints/manifest
 */

import { randomUUID } from 'node:crypto'
import { open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { verifyFile, type Signer } from './signing.js'
import {
	CHECKPOINT_SCHEMA_VERSION,
	CheckpointError,
	type CapturedNote,
	type CapturedPath,
	type CheckpointManifest,
	type CheckpointState,
	type FileState,
	type MutationOp,
} from './types.js'

/** `<session>/<n>` — the directory one checkpoint owns. */
export function manifestDirectory(root: string, session: string, n: number): string {
	return join(root, session, String(n))
}

/** JSON as it is written: two-space indent so `z1 checkpoints show` is readable. */
export function serializeManifest(manifest: CheckpointManifest): string {
	return `${JSON.stringify(manifest, null, 2)}\n`
}

/** What a reader got: the manifest, or why it is not usable. */
export type ManifestRead =
	| { ok: true; manifest: CheckpointManifest }
	| { ok: false; reason: 'missing' | 'unverified' | 'unreadable' | 'newer'; detail: string }

/**
 * Write `manifest.json` and `manifest.sig` atomically into an existing
 * directory: temp file, fsync, rename. `mode: 0o600` because a checkpoint holds
 * the bytes of a file that may be private.
 */
export async function writeManifest(
	directory: string,
	manifest: CheckpointManifest,
	signer: Signer,
): Promise<void> {
	const text = serializeManifest(manifest)
	const target = join(directory, 'manifest.json')
	const temp = join(directory, `manifest.${randomUUID()}.tmp`)
	const handle = await open(temp, 'wx', 0o600)
	try {
		await handle.writeFile(text, 'utf8')
		await handle.sync()
	} finally {
		await handle.close()
	}
	await rename(temp, target)
	await writeSignature(`${directory}/manifest.sig`, Buffer.from(text, 'utf8'), signer)
}

/** Sign exact bytes into `path` through a temp file in the same directory. */
async function writeSignature(path: string, bytes: Buffer, signer: Signer): Promise<void> {
	const temp = `${path}.${randomUUID()}.tmp`
	await writeFile(temp, `${signer.sign(bytes)}\n`, { encoding: 'utf8', mode: 0o600 })
	await rename(temp, path)
}

/** Read and verify one manifest. A newer schema is `newer`, not a parse error. */
export async function readManifest(
	root: string,
	signer: Signer,
	session: string,
	n: number,
): Promise<ManifestRead> {
	const directory = manifestDirectory(root, session, n)
	const file = join(directory, 'manifest.json')
	let text: string
	try {
		text = await readFile(file, 'utf8')
	} catch (error) {
		const code = (error as { code?: string }).code
		return { ok: false, reason: 'missing', detail: code === 'ENOENT' ? 'no manifest.json' : `cannot read (${code ?? 'error'})` }
	}
	if (!(await verifyFile(signer, file, join(directory, 'manifest.sig')))) {
		return { ok: false, reason: 'unverified', detail: 'not signed by this machine' }
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		return { ok: false, reason: 'unreadable', detail: 'manifest.json is not JSON' }
	}
	const version = record(parsed)?.['schemaVersion']
	if (typeof version === 'number' && version !== CHECKPOINT_SCHEMA_VERSION) {
		return {
			ok: false,
			reason: 'newer',
			detail: `manifest.json has schemaVersion ${String(version)}; this build reads ${String(CHECKPOINT_SCHEMA_VERSION)}`,
		}
	}
	try {
		return { ok: true, manifest: parseManifest(parsed) }
	} catch (error) {
		return {
			ok: false,
			reason: 'unreadable',
			detail: error instanceof CheckpointError ? error.message : 'manifest.json is not a checkpoint',
		}
	}
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined
}

function text(source: Record<string, unknown>, key: string): string {
	const value = source[key]
	if (typeof value !== 'string') throw new CheckpointError('E_CHECKPOINT_UNREADABLE', `manifest.${key} is not text`)
	return value
}

function count(source: Record<string, unknown>, key: string): number {
	const value = source[key]
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', `manifest.${key} is not a number`)
	}
	return value
}

const STATES: readonly CheckpointState[] = ['open', 'committed', 'unchanged', 'failed', 'undo']

function state(source: Record<string, unknown>): CheckpointState {
	const value = source['state']
	if (typeof value !== 'string' || !STATES.includes(value as CheckpointState)) {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', 'manifest.state is not a checkpoint state')
	}
	return value as CheckpointState
}

const OPS: readonly MutationOp[] = ['write', 'mkdir', 'remove', 'move', 'opaque']

/** A file state, with `sha256` present only for a copied file. */
function fileState(raw: unknown, where: string): FileState {
	const source = record(raw)
	if (source === undefined) throw new CheckpointError('E_CHECKPOINT_UNREADABLE', `${where} is not an object`)
	const kind = source['kind']
	if (kind === 'absent') return { kind: 'absent' }
	if (kind === 'unknown') return { kind: 'unknown' }
	if (kind === 'symlink') return { kind: 'symlink', target: text(source, 'target') }
	if (kind !== 'file') throw new CheckpointError('E_CHECKPOINT_UNREADABLE', `${where}.kind is unknown`)
	const size = count(source, 'size')
	const mtimeMs = count(source, 'mtimeMs')
	const mode = text(source, 'mode')
	const sha256 = source['sha256']
	if (sha256 === undefined) return { kind: 'file', size, mtimeMs, mode }
	if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', `${where}.sha256 is not a digest`)
	}
	return { kind: 'file', sha256, size, mtimeMs, mode }
}

/** Validate one captured path. Exported because the index validator reuses it. */
export function parseCapturedPath(raw: unknown, index: number): CapturedPath {
	const source = record(raw)
	if (source === undefined) {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', `manifest.files[${String(index)}] is not an object`)
	}
	const op = source['op']
	if (typeof op !== 'string' || !OPS.includes(op as MutationOp)) {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', `manifest.files[${String(index)}].op is unknown`)
	}
	const path = text(source, 'path')
	const captured: CapturedPath = {
		path,
		op: op as MutationOp,
		before: fileState(source['before'], `manifest.files[${String(index)}].before`),
		after: source['after'] === null ? null : fileState(source['after'], `manifest.files[${String(index)}].after`),
		blob: null,
	}
	const to = source['to']
	if (typeof to === 'string') captured.to = to
	const blob = source['blob']
	if (typeof blob === 'string') {
		if (!/^[0-9a-f]{64}$/.test(blob)) {
			throw new CheckpointError('E_CHECKPOINT_UNREADABLE', `manifest.files[${String(index)}].blob is not a digest`)
		}
		captured.blob = blob
	}
	const note = source['note']
	if (typeof note === 'string') captured.note = note as CapturedNote
	const detail = source['detail']
	if (typeof detail === 'string') captured.detail = detail
	return captured
}

/** Parse a manifest that already verified; every field is checked. */
export function parseManifest(raw: unknown): CheckpointManifest {
	const source = record(raw)
	if (source === undefined) throw new CheckpointError('E_CHECKPOINT_UNREADABLE', 'manifest.json is not an object')
	if (source['schemaVersion'] !== CHECKPOINT_SCHEMA_VERSION) {
		throw new CheckpointError(
			'E_CHECKPOINT_UNREADABLE',
			`manifest.json has schemaVersion ${String(source['schemaVersion'])}`,
		)
	}
	const files = source['files']
	if (!Array.isArray(files)) {
		throw new CheckpointError('E_CHECKPOINT_UNREADABLE', 'manifest.files is not an array')
	}
	const notes: string[] = []
	const rawNotes = source['notes']
	if (Array.isArray(rawNotes)) {
		for (const note of rawNotes) if (typeof note === 'string') notes.push(note)
	}
	return {
		schemaVersion: CHECKPOINT_SCHEMA_VERSION,
		n: count(source, 'n'),
		session: text(source, 'session'),
		runId: text(source, 'runId'),
		owner: text(source, 'owner'),
		turn: count(source, 'turn'),
		tool: text(source, 'tool'),
		at: text(source, 'at'),
		state: state(source),
		files: files.map((entry, index) => parseCapturedPath(entry, index)),
		notes,
	}
}

/** Remove a checkpoint directory that no index entry names (sweeper, eviction). */
export async function removeManifest(directory: string): Promise<void> {
	await unlink(join(directory, 'manifest.sig')).catch(() => {})
	await unlink(join(directory, 'manifest.json')).catch(() => {})
}
