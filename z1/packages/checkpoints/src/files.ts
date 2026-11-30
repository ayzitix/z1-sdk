/**
 * The byte-level primitives a capture and a rewind share: hashing, streaming a
 * copy, reading a blob back, and writing a file without ever truncating one.
 *
 * They live in their own module because `store.ts` and `rewind.ts` both need
 * them and neither is the other's caller: a shared module is the only shape
 * with no import cycle.
 *
 * Two rules are enforced here rather than trusted:
 *
 * - a digest always comes from the bytes on disk, never from a decoded string.
 *   The worker's broker hands tools decoded UTF-8, so a string digest is not a
 *   digest of the file (`z1-tools/lib/atomic.js` `hashFileBytes` exists for the
 *   same reason).
 * - a write is temp-in-the-target-directory then `rename` over the target, so
 *   the file is never truncated in place and an unwritable target keeps its old
 *   bytes (§C.4).
 *
 * @module @z1/checkpoints/files
 */

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, lstat, open, readFile, readlink, rename, unlink, utimes } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { blobPath, modeWord, type StorePaths } from './paths.js'
import { CheckpointError, type FileState } from './types.js'

/** `2.0 GiB`, `1.4 KiB`, `812 B`: binary units with one decimal (§C.6). */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
	if (bytes < 1024) return `${String(Math.round(bytes))} B`
	const units = ['KiB', 'MiB', 'GiB', 'TiB'] as const
	let value = bytes / 1024
	let index = 0
	while (value >= 1024 && index < units.length - 1) {
		value /= 1024
		index += 1
	}
	return `${value.toFixed(1)} ${units[index] ?? 'TiB'}`
}

/** Stream a file through sha256. */
export async function digestFile(path: string): Promise<string> {
	const hash = createHash('sha256')
	for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
		hash.update(chunk as Buffer)
	}
	return hash.digest('hex')
}

/** Copy `source` into `destination` while hashing; the digest names the blob. */
export async function copyAndHash(
	source: string,
	destination: string,
): Promise<{ sha256: string; size: number }> {
	const hash = createHash('sha256')
	let size = 0
	const handle = await open(destination, 'wx', 0o600)
	try {
		for await (const chunk of createReadStream(source, { highWaterMark: 1024 * 1024 })) {
			const bytes = chunk as Buffer
			hash.update(bytes)
			size += bytes.length
			await handle.write(bytes)
		}
		await handle.sync()
	} finally {
		await handle.close()
	}
	return { sha256: hash.digest('hex'), size }
}

/**
 * What is at `path` right now, as a manifest records it — `lstat`, so a final
 * symbolic link is reported as a link rather than silently followed.
 */
export async function stateOf(path: string, withDigest: boolean): Promise<FileState> {
	let info
	try {
		info = await lstat(path)
	} catch (error) {
		if ((error as { code?: string }).code === 'ENOENT') return { kind: 'absent' }
		return { kind: 'unknown' }
	}
	if (info.isSymbolicLink()) {
		const target = await readlink(path).catch(() => '')
		return { kind: 'symlink', target }
	}
	if (!info.isFile()) return { kind: 'unknown' }
	const state: FileState = {
		kind: 'file',
		size: info.size,
		mode: modeWord(info.mode),
		mtimeMs: Math.round(info.mtimeMs),
	}
	return withDigest ? { ...state, sha256: await digestFile(path) } : state
}

/** Two file states describe the same bytes, mode and mtime aside (§A.5). */
export function sameState(left: FileState | null, right: FileState | null): boolean {
	if (left === null || right === null) return left === right
	if (left.kind !== right.kind) return false
	if (left.kind === 'file' && right.kind === 'file') {
		if (left.sha256 !== undefined && right.sha256 !== undefined) return left.sha256 === right.sha256
		return left.size === right.size && left.mtimeMs === right.mtimeMs
	}
	if (left.kind === 'symlink' && right.kind === 'symlink') return left.target === right.target
	return true
}

/** Read a blob and prove it is the bytes its name promises (§B.9, `E_BLOB`). */
export async function readBlob(paths: StorePaths, digest: string, expectedSize: number): Promise<Buffer> {
	let bytes: Buffer
	try {
		bytes = await readFile(blobPath(paths, digest))
	} catch {
		throw new CheckpointError(
			'E_BLOB',
			`checkpoint store: blob ${digest.slice(0, 12)} is missing`,
		)
	}
	const actual = createHash('sha256').update(bytes).digest('hex')
	if (actual !== digest) {
		throw new CheckpointError(
			'E_BLOB',
			`checkpoint store: blob ${digest.slice(0, 12)} hashes to ${actual.slice(0, 12)}; the bytes are not the recorded ones`,
		)
	}
	if (bytes.length !== expectedSize) {
		throw new CheckpointError(
			'E_BLOB',
			`checkpoint store: blob ${digest.slice(0, 12)} is ${String(bytes.length)} bytes, not ${String(expectedSize)}`,
		)
	}
	return bytes
}

/** `.name.z1-rewind-<rand>` beside the target: the temp a restore renames from. */
export function rewindTempName(target: string): string {
	return join(dirname(target), `.${basename(target)}.z1-rewind-${randomUUID().slice(0, 8)}`)
}

/**
 * Write `bytes` over `target` without ever truncating it: temp file in the same
 * directory, fsync, `rename` over the target, then mode and mtime as a courtesy
 * (Windows only stores the read-only bit, so those failures are not failures).
 */
export async function writeOver(target: string, bytes: Buffer, mode: string, mtimeMs: number): Promise<void> {
	const temp = rewindTempName(target)
	const handle = await open(temp, 'wx', 0o600)
	try {
		await handle.write(bytes)
		await handle.sync()
	} finally {
		await handle.close()
	}
	try {
		await rename(temp, target)
	} catch (error) {
		await unlink(temp).catch(() => {})
		throw error
	}
	await chmod(target, Number.parseInt(mode, 8)).catch(() => {})
	await utimes(target, new Date(mtimeMs), new Date(mtimeMs)).catch(() => {})
}
