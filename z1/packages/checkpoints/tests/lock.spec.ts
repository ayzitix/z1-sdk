/**
 * The store's one mutual exclusion, tested on its own.
 *
 * There was no test here, and the defect that cost a checkpoint was exactly the
 * case a test states: `withLock` creates the name with `open(..., 'wx')` and
 * writes the body one `await` later, so a live holder's lock is an empty file
 * for a moment. A contender that read that empty body as "no holder" computed
 * an infinite age, unlinked a lock whose owner was running, and ran inside
 * another z1's read-modify-write of `index.json` — and the next `sweepUnlocked`
 * removed the directory no entry named any more.
 *
 * The three empty-or-truncated cases below are that window, held open
 * deliberately: the body is missing and the mtime is young, which must read as
 * "a holder is writing right now". They are paired with the opposite case — an
 * empty body past the stale budget *is* reclaimed — because a fix that simply
 * never reclaims an unreadable lock would wedge the store forever instead.
 *
 * Each test drives `withStoreLock` directly, on a real file in a real temp
 * directory: the subject is the bytes on disk and the token in them, so a mock
 * filesystem would test the mock.
 *
 * @module tests/lock
 */

import { mkdtemp, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { CheckpointError, withStoreLock } from '../src/index.js'

import { cleanup, track } from './helpers.js'

afterEach(cleanup)

/** A path a test may create a lock at; the directory is removed afterwards. */
async function lockPath(): Promise<string> {
	const root = track(await mkdtemp(join(tmpdir(), 'z1-lock-')))
	return join(root, 'index.lock')
}

/**
 * A latch, so one test can hold a lock open across an assertion.
 *
 * `entered` settles when `signal()` is called. Without it a test cannot say
 * "the lock is held *now*": a body that awaits a promise the test controls is
 * the only way to keep a holder inside its critical section.
 */
function latch(): { entered: Promise<void>; signal: () => void } {
	let settle = (): void => {}
	const entered = new Promise<void>((resolvePromise) => {
		settle = () => {
			resolvePromise()
		}
	})
	return {
		entered,
		signal: () => {
			settle()
		},
	}
}

/** A body as `withLock` writes one, for a holder whose body says it started at `at`. */
function bodyOf(token: string, at: number): string {
	return JSON.stringify({ token, pid: 4242, at })
}

/** The token in a lock file, or a failure naming what was there instead. */
async function tokenOf(path: string): Promise<string> {
	const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
	if (typeof parsed !== 'object' || parsed === null) throw new Error(`${path} has no lock body`)
	const token = (parsed as { token?: unknown }).token
	if (typeof token !== 'string') throw new Error(`${path} has no token`)
	return token
}

/** `true` when the name exists: the lock is still on disk. */
async function present(path: string): Promise<boolean> {
	try {
		await stat(path)
		return true
	} catch {
		return false
	}
}

/** The answer, or the error that came instead: a refusal is data in these tests. */
async function attempt<T>(work: Promise<T>): Promise<unknown> {
	return await work.then(
		(value) => value,
		(error: unknown) => error,
	)
}

function refusalOf(answer: unknown): CheckpointError {
	if (!(answer instanceof CheckpointError)) throw new Error(`expected a CheckpointError, got ${String(answer)}`)
	return answer
}

function wait(ms: number): Promise<void> {
	return new Promise((resolvePromise) => {
		setTimeout(resolvePromise, ms)
	})
}

test('two callers: one acquires, the other answers the documented refusal with E_LOCK', async () => {
	const path = await lockPath()
	const inside = latch()
	const finish = latch()

	const holder = withStoreLock({ path }, async () => {
		inside.signal()
		await finish.entered
		return 'first'
	})
	await inside.entered

	const refused = await attempt(withStoreLock({ path, waitMs: 120, retryMs: 5 }, async () => 'second'))
	const refusal = refusalOf(refused)
	expect(refusal.code).toBe('E_LOCK')
	expect(refusal.message).toBe('another z1 holds .z1/checkpoints/index.lock')

	finish.signal()
	// The holder was inside for the whole attempt above, and it still finished:
	// the refusal cost the second caller its turn, not the first its section.
	await expect(holder).resolves.toBe('first')
	expect(await present(path)).toBe(false)
})

test('a lock left by a dead holder past the stale budget is reclaimed', async () => {
	const path = await lockPath()
	const deadAt = Date.now() - 60_000
	await writeFile(path, bodyOf('dead-holder', deadAt), 'utf8')
	await utimes(path, new Date(deadAt), new Date(deadAt))

	await expect(withStoreLock({ path, waitMs: 500, retryMs: 5 }, async () => 'reclaimed')).resolves.toBe('reclaimed')
	expect(await present(path)).toBe(false)
})

test('an empty body is not reclaimed while its mtime is young', async () => {
	const path = await lockPath()
	// The window between `open(path, 'wx')` and the body write: the name exists,
	// the body does not, and the holder is alive and about to fill it in.
	await writeFile(path, '', 'utf8')

	const refused = await attempt(withStoreLock({ path, waitMs: 150, retryMs: 5 }, async () => 'stole it'))
	expect(refusalOf(refused).code).toBe('E_LOCK')
	// Still there, still empty: nothing deleted a live holder's lock.
	expect(await readFile(path, 'utf8')).toBe('')
})

test('a truncated body is not reclaimed while its mtime is young', async () => {
	const path = await lockPath()
	// `writeFile` lands in chunks, so the body can be this for a moment too.
	await writeFile(path, '{"token":"live-holder","pid":4242,"at":', 'utf8')

	const refused = await attempt(withStoreLock({ path, waitMs: 150, retryMs: 5 }, async () => 'stole it'))
	expect(refusalOf(refused).code).toBe('E_LOCK')
	expect(await readFile(path, 'utf8')).toBe('{"token":"live-holder","pid":4242,"at":')
})

test('an empty body is reclaimed once it is past the stale budget', async () => {
	const path = await lockPath()
	// A holder that died between creating the name and writing the body. The
	// budget is the only thing that may reclaim it — never the missing body.
	const deadAt = Date.now() - 60_000
	await writeFile(path, '', 'utf8')
	await utimes(path, new Date(deadAt), new Date(deadAt))

	await expect(withStoreLock({ path, waitMs: 500, retryMs: 5 }, async () => 'reclaimed')).resolves.toBe('reclaimed')
	expect(await present(path)).toBe(false)
})

test('a holder that finishes releases and the next caller acquires', async () => {
	const path = await lockPath()
	const order: string[] = []

	await withStoreLock({ path, waitMs: 500, retryMs: 5 }, async () => {
		order.push('first')
		expect(await present(path)).toBe(true)
	})
	// Sequential, so the second call can only run because the first released.
	await withStoreLock({ path, waitMs: 500, retryMs: 5 }, async () => {
		order.push('second')
		expect(await present(path)).toBe(true)
	})

	expect(order).toEqual(['first', 'second'])
	expect(await present(path)).toBe(false)
})

test('a holder reclaimed as stale does not delete its successor\u2019s lock', async () => {
	const path = await lockPath()
	const inside = latch()
	const finish = latch()

	// Held past a 40 ms stale budget, which is what a paused holder looks like.
	const reclaimed = withStoreLock({ path, staleMs: 40 }, async () => {
		inside.signal()
		await finish.entered
		return 'reclaimed'
	})
	await inside.entered
	const oldToken = await tokenOf(path)
	await wait(60)

	const successorInside = latch()
	const successorFinish = latch()
	const successor = withStoreLock({ path, staleMs: 40, waitMs: 1_000, retryMs: 5 }, async () => {
		successorInside.signal()
		await successorFinish.entered
		return 'successor'
	})
	await successorInside.entered
	const successorToken = await tokenOf(path)
	expect(successorToken).not.toBe(oldToken)

	// The old holder wakes up and releases. Its token is not the body it finds,
	// so it must leave the name alone: the section belongs to the successor.
	finish.signal()
	await expect(reclaimed).resolves.toBe('reclaimed')
	expect(await present(path)).toBe(true)
	expect(await tokenOf(path)).toBe(successorToken)

	const third = await attempt(withStoreLock({ path, waitMs: 100, retryMs: 5 }, async () => 'third'))
	expect(refusalOf(third).code).toBe('E_LOCK')

	successorFinish.signal()
	await expect(successor).resolves.toBe('successor')
	expect(await present(path)).toBe(false)
})
