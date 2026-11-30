/**
 * The store's one mutual exclusion.
 *
 * Two writers must never interleave an index read-modify-write: the index is
 * the commit point of a checkpoint, so a lost update would leave a directory
 * that no reader can see or a number that two checkpoints share. The lock is
 * therefore a file created with the exclusive flag — the only atomic
 * create-the-name-or-fail primitive every platform here has.
 *
 * It is deliberately **not** `@z1/session`'s `acquireLock`: that one is
 * synchronous and spins, which would block a streaming turn's event loop for up
 * to a second. This one awaits.
 *
 * There is no heartbeat because the critical section is bounded: one small read
 * and one atomic write, plus the blob copies a capture makes before it commits.
 * A holder that disappears is reclaimed once its lock is `staleMs` old, and the
 * token in the body is what stops a reclaimed holder from deleting the lock its
 * successor now owns (`@z1/session` uses the same rule). Until the body is
 * written, that age comes from the file's own mtime: an empty lock is a holder
 * in the middle of writing it, never evidence that nobody holds the lock.
 *
 * @module @z1/checkpoints/lock
 */

import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'

import { LOCK_RETRY_MS, LOCK_STALE_MS, LOCK_WAIT_MS } from './types.js'
import { CheckpointError } from './types.js'

/** What a lock holder writes into `index.lock`. */
interface LockBody {
	token: string
	pid: number
	/** When the body was written; absent from a body this build did not write. */
	at: number | undefined
}

export interface LockOptions {
	path: string
	/** Age after which another holder is presumed dead. */
	staleMs?: number
	/** How long to wait before giving up. */
	waitMs?: number
	retryMs?: number
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolvePromise) => {
		setTimeout(resolvePromise, ms)
	})
}

async function lockBody(path: string): Promise<LockBody | undefined> {
	try {
		const text = await readFile(path, 'utf8')
		const parsed: unknown = JSON.parse(text)
		if (typeof parsed !== 'object' || parsed === null) return undefined
		const record = parsed as Record<string, unknown>
		if (typeof record['token'] !== 'string') return undefined
		const at = record['at']
		return {
			token: record['token'],
			pid: typeof record['pid'] === 'number' ? record['pid'] : -1,
			at: typeof at === 'number' ? at : undefined,
		}
	} catch {
		return undefined
	}
}

/**
 * How old the lock at `path` is, in ms; `undefined` when the name has gone.
 *
 * A body that does not parse is aged from the file's own mtime, never from
 * `Number.POSITIVE_INFINITY`. The name is created one `await` before the body
 * is written, so a live holder's lock is empty or half-written for exactly that
 * long — and reading that stretch as "no holder" is what let a contender delete
 * a lock whose owner was inside the section, then lose the owner's index update.
 * The mtime is the create time, so such a lock stays young until it is `staleMs`
 * old like any other; a holder that died before writing its body is reclaimed on
 * that same budget rather than never.
 */
async function lockAgeMs(path: string): Promise<number | undefined> {
	const held = await lockBody(path)
	if (held?.at !== undefined) return Date.now() - held.at
	const stats = await stat(path).catch(() => undefined)
	return stats === undefined ? undefined : Date.now() - stats.mtimeMs
}

/**
 * Run `body` while holding `options.path`.
 *
 * A lock that cannot be taken within `waitMs` throws `E_LOCK`; the store turns
 * that into the §A.7 line and lets the call proceed, because no checkpoint is
 * never a reason to fail a tool that would have worked.
 */
export async function withLock<T>(options: LockOptions, body: () => Promise<T>): Promise<T> {
	const waitMs = options.waitMs ?? LOCK_WAIT_MS
	const staleMs = options.staleMs ?? LOCK_STALE_MS
	const retryMs = options.retryMs ?? LOCK_RETRY_MS
	const deadline = Date.now() + waitMs
	const token = randomUUID()

	for (;;) {
		let handle
		try {
			handle = await open(options.path, 'wx')
		} catch (error) {
			if ((error as { code?: string }).code !== 'EEXIST') throw error
			const age = await lockAgeMs(options.path)
			if (age !== undefined && age > staleMs) {
				// Past the budget with a body this build cannot read: a holder that
				// died before writing one, or one long gone. Its token is unknown,
				// so this is the one unlink that the token cannot guard.
				await unlink(options.path).catch(() => {})
				continue
			}
			if (Date.now() > deadline) {
				throw new CheckpointError(
					'E_LOCK',
					'another z1 holds .z1/checkpoints/index.lock',
				)
			}
			await sleep(retryMs)
			continue
		}
		try {
			const written: LockBody = { token, pid: process.pid, at: Date.now() }
			await handle.writeFile(JSON.stringify(written), 'utf8')
		} finally {
			await handle.close()
		}
		break
	}

	try {
		return await body()
	} finally {
		const held = await lockBody(options.path)
		// Only the owner removes the name: a lock reclaimed as stale belongs to
		// its new owner, and deleting it would hand the section to a third.
		if (held !== undefined && held.token === token) {
			await unlink(options.path).catch(() => {})
		}
	}
}

/** Make a store directory exist; `0700` like every other z1 state directory. */
export async function ensureDirectory(path: string): Promise<void> {
	await mkdir(path, { recursive: true, mode: 0o700 })
}
