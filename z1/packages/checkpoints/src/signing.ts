/**
 * The store is authenticated, not trusted.
 *
 * `.z1/` lives inside the workspace, so a cloned repository can ship a
 * `.z1/checkpoints/` tree — and `z1 rewind` would then write repo-chosen bytes
 * over the user's files, triggered by a command the user typed themselves.
 * That is a worse primitive than any hook, so the index and every manifest
 * carry `HMAC-SHA256` under a per-user key that lives outside the workspace
 * (§B.8). Signing the manifest authenticates the blobs it names, because the
 * manifest asserts their digests and each blob is re-hashed again on restore.
 *
 * Losing the key is a *supported, loud* failure: a missing key is regenerated
 * with one warning, and everything written before it reads as `unverified`.
 * Silently trusting a store would not be supported.
 *
 * This is not a defence against a process running as the same user — nothing
 * is. It is a defence against a workspace the user did not write.
 *
 * @module @z1/checkpoints/signing
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { CheckpointError, KEY_FILE_NAME, KEY_PATH_ENV } from './types.js'

/** Where the key lives: `~/.z1/checkpoint.key`, or the test override. */
export function keyPath(env: Record<string, string | undefined>): string {
	const override = env[KEY_PATH_ENV]
	if (override !== undefined && override !== '') return override
	return join(homedir(), '.z1', KEY_FILE_NAME)
}

/** The one thing that can prove a file was written by this machine. */
export interface Signer {
	readonly keyPath: string
	/** Lowercase hex `HMAC-SHA256` of the exact bytes. */
	sign(bytes: Buffer): string
	/** Constant-time comparison; `false` for anything that is not our digest. */
	verify(bytes: Buffer, signature: string): boolean
	/** `true` when this run had to create the key (so old entries cannot verify). */
	readonly created: boolean
}

function signer(key: Buffer, path: string, created: boolean): Signer {
	return {
		keyPath: path,
		created,
		sign(bytes: Buffer): string {
			return createHmac('sha256', key).update(bytes).digest('hex')
		},
		verify(bytes: Buffer, signature: string): boolean {
			const expected = signer(key, path, created).sign(bytes)
			const got = signature.trim().toLowerCase()
			if (got.length !== expected.length) return false
			return timingSafeEqual(Buffer.from(got, 'utf8'), Buffer.from(expected, 'utf8'))
		},
	}
}

/**
 * Load the key, creating it (0600, `wx`) on first use.
 *
 * A key that exists but is unreadable, empty or not hex is `E_KEY`: a
 * checkpoint store that cannot sign must refuse to write rather than write
 * something no rewind will accept.
 */
export async function loadSigner(
	env: Record<string, string | undefined>,
	log?: (level: 'warn', message: string) => void,
): Promise<Signer> {
	const path = keyPath(env)
	let created = false
	let raw: string
	try {
		raw = await readFile(path, 'utf8')
	} catch (error) {
		if ((error as { code?: string }).code !== 'ENOENT') {
			throw new CheckpointError('E_KEY', `checkpoint store: cannot read the key at ${path}`)
		}
		await mkdir(dirname(path), { recursive: true, mode: 0o700 })
		const bytes = randomBytes(32).toString('hex')
		let handle
		try {
			handle = await open(path, 'wx', 0o600)
		} catch (race) {
			if ((race as { code?: string }).code !== 'EEXIST') throw race
			// Another process created it first; use theirs.
			raw = await readFile(path, 'utf8')
			return signer(keyFrom(raw, path), path, false)
		}
		try {
			await handle.writeFile(bytes, 'utf8')
		} finally {
			await handle.close()
		}
		await chmod(path, 0o600).catch(() => {})
		created = true
		log?.(
			'warn',
			`no key at ${path}; created one — checkpoints written before this key cannot be restored`,
		)
		return signer(keyFrom(bytes, path), path, true)
	}
	return signer(keyFrom(raw, path), path, created)
}

/**
 * The key bytes. Any lossless mapping of the stored text is enough — it never
 * leaves this process — so the hex text is hashed once and used as the key.
 */
function keyFrom(raw: string, path: string): Buffer {
	const text = raw.trim()
	if (!/^[0-9a-f]{64}$/i.test(text)) {
		throw new CheckpointError(
			'E_KEY',
			`checkpoint store: the key at ${path} is not 32 hex-encoded bytes`,
		)
	}
	return Buffer.from(text, 'hex')
}

/** Read a signature file, or `undefined` when it is missing. */
export async function readSignature(path: string): Promise<string | undefined> {
	try {
		return (await readFile(path, 'utf8')).trim()
	} catch {
		return undefined
	}
}

/** Does `file` verify against `signature`? A missing pair is `false`, never a throw. */
export async function verifyFile(
	signerSource: Signer,
	file: string,
	signaturePath: string,
): Promise<boolean> {
	const signature = await readSignature(signaturePath)
	if (signature === undefined) return false
	let bytes: Buffer
	try {
		bytes = await readFile(file)
	} catch {
		return false
	}
	return signerSource.verify(bytes, signature)
}
