/**
 * The store: capture before a call, commit after it, list, prune, sweep.
 *
 * The invariant everything else rests on is §B.5, and it is worth stating in the
 * code that enforces it: **a directory under `<session>/` that a reader can see
 * is a complete checkpoint, and the set of live checkpoints is exactly what
 * `index.json` names.** A checkpoint is therefore assembled in `tmp/`, renamed
 * onto a fresh name, and only then published by one atomic index rewrite — all
 * under one lock. Every partial state is either invisible or already
 * restorable, which is why the store needs no journal of its own: the index and
 * the manifests *are* the journal.
 *
 * Two asymmetries are deliberate:
 *
 * - a capture is **best effort** (§A.8). It fails a call for nothing: a refused
 *   path becomes a note, an exceeded cap becomes a note, a lock somebody else
 *   holds becomes a note, and the call runs. A rewind is the opposite — it is
 *   not a tool call, so nothing in it has to be forgiving.
 * - the before-image is committed *before* dispatch and the after-image is
 *   recorded afterwards (§A.5). A crash between the two leaves an `open` entry
 *   that a rewind still restores, refusing only the deletions it cannot verify.
 *
 * Bytes are copied, never decoded, because a blob *is* the file; that is what
 * makes a byte-identical restore possible at all, and the reason a 2 GiB `move`
 * is recorded entry-only instead of read (§A.7).
 *
 * @module @z1/checkpoints/store
 */

import { randomUUID } from 'node:crypto'
import { readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { ToolMutation } from '@z1/runtime'

import { copyAndHash, sameState, stateOf } from './files.js'
import {
	allocate,
	blobBytesOnDisk,
	entryFromManifest,
	readIndex,
	writeIndex,
} from './index-file.js'
import { ensureDirectory, withLock as withFileLock } from './lock.js'
import { manifestDirectory, readManifest, removeManifest, writeManifest } from './manifest.js'
import { blobPath, ownStateReason, resolveTarget, sessionDirectory, storePaths, type StorePaths } from './paths.js'
import { applyRewind, planRewind, type RewindContext } from './rewind.js'
import { loadSigner, type Signer } from './signing.js'
import {
	CAPTURE_BUDGET_MS,
	CheckpointError,
	KEEP_AT_LEAST,
	MAX_CALL_BYTES,
	MAX_CAPTURE_BYTES,
	MAX_CHECKPOINTS_PER_SESSION,
	MAX_FILES_PER_CALL,
	MAX_CHECKPOINTS_TOTAL,
	STALE_TMP_MS,
	STORE_MAX_BYTES,
	type CaptureInput,
	type CaptureReceipt,
	type CapturedPath,
	type CheckpointEntry,
	type CheckpointIndex,
	type CheckpointManifest,
	type IndexEntry,
	type PruneReport,
	type RewindMode,
	type RewindPlan,
	type RewindReport,
} from './types.js'

/** How a store reports a problem it decided not to raise. */
export type CheckpointLog = (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void

/** Retention as data, because the rule and the budget are separate concerns. */
export interface RetentionLimits {
	maxPerSession: number
	maxTotal: number
	maxBytes: number
	keepAtLeast: number
}

export const DEFAULT_RETENTION: RetentionLimits = {
	maxPerSession: MAX_CHECKPOINTS_PER_SESSION,
	maxTotal: MAX_CHECKPOINTS_TOTAL,
	maxBytes: STORE_MAX_BYTES,
	keepAtLeast: KEEP_AT_LEAST,
}

export interface CheckpointStoreOptions {
	/** Absolute workspace root; a relative one is refused (§B.1). */
	workspace: string
	/** Default session for captures; `local` when absent. */
	session?: string
	env?: Record<string, string | undefined>
	log?: CheckpointLog
	/** Retention overrides, so a test can exercise the rule at a cheap budget. */
	retention?: Partial<RetentionLimits>
	/** Capture budget; a capture past it is abandoned (§A.8.3). */
	budgetMs?: number
}

/** What `z1 checkpoints show` prints, without guessing. */
export interface CheckpointDescription {
	entry: IndexEntry
	manifest?: CheckpointManifest
	/** Why the manifest could not be read, when it could not. */
	problem?: string
}

/** What a plan needs: an explicit number, or "the newest one of my session". */
export interface RewindRequest {
	/** The checkpoint to undo to; its own change is not restored. */
	from?: number
	/** An explicit session, which makes the act explicit (§C.3 item 6). */
	session?: string
	mode?: RewindMode
}

export interface CheckpointStore {
	readonly workspace: string
	readonly root: string
	/** Capture the before-images of one mutating call. Never fails the call. */
	capture(input: CaptureInput): Promise<CaptureReceipt>
	/** Record the after-images of a captured call. Best effort. */
	finalize(n: number): Promise<void>
	list(options?: { session?: string; all?: boolean }): Promise<readonly IndexEntry[]>
	describe(n: number): Promise<CheckpointDescription | undefined>
	plan(request?: RewindRequest): Promise<RewindPlan>
	apply(plan: RewindPlan, options?: { dryRun?: boolean }): Promise<RewindReport>
	prune(): Promise<PruneReport>
	sweep(): Promise<void>
	/** Why the store refused last, so a turn logs it once and not per call. */
	lastRefusal(): string | undefined
}

/** A timer whose promise the capture race can lose without leaking it. */
function budgetTimer(ms: number, message: string): { promise: Promise<never>; cancel(): void } {
	let timer: ReturnType<typeof setTimeout> | undefined
	const promise = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new CheckpointError('E_USAGE', message))
		}, ms)
		timer.unref?.()
	})
	return {
		promise,
		cancel(): void {
			if (timer !== undefined) clearTimeout(timer)
		},
	}
}

/** The mutations a capture records: `opaque` wins, a duplicate path is kept once. */
export function dedupeMutations(mutations: readonly ToolMutation[]): readonly ToolMutation[] {
	if (mutations.some((mutation) => mutation.op === 'opaque')) return [{ path: '', op: 'opaque' }]
	const seen = new Set<string>()
	const kept: ToolMutation[] = []
	for (const mutation of mutations) {
		const key = `${mutation.op}\u0000${mutation.path}\u0000${mutation.to ?? ''}`
		if (seen.has(key)) continue
		seen.add(key)
		kept.push(mutation)
	}
	return kept
}

/** A model-facing note has exactly two parts: what happened, and what it costs. */
function note(what: string, consequence: string): string {
	return `${what} · ${consequence}`
}

export function createCheckpointStore(options: CheckpointStoreOptions): CheckpointStore {
	const paths = storePaths(options.workspace)
	const limits: RetentionLimits = { ...DEFAULT_RETENTION, ...options.retention }
	const log: CheckpointLog = options.log ?? (() => {})
	const env = options.env ?? {}
	const defaultSession = sessionDirectory(options.session)
	const budgetMs = options.budgetMs ?? CAPTURE_BUDGET_MS
	let lastRefusal: string | undefined

	let signerPromise: Promise<Signer> | undefined

	function signer(): Promise<Signer> {
		signerPromise ??= loadSigner(env, (level, message) => {
			log(level, message)
		})
		return signerPromise
	}

	async function withLock<T>(body: () => Promise<T>): Promise<T> {
		return await withFileLock({ path: paths.lock }, body)
	}

	async function ensureRoot(): Promise<void> {
		await ensureDirectory(paths.root)
		await ensureDirectory(paths.blobs)
		await ensureDirectory(paths.tmp)
		// `git add -A` must not commit the user's file bytes; the session store
		// ships the same file for the same reason.
		await writeFile(join(paths.root, '.gitignore'), '*\n', { encoding: 'utf8', mode: 0o600 }).catch(() => {})
	}

	function newerError(): CheckpointError {
		return new CheckpointError(
			'E_CHECKPOINT_NEWER',
			'checkpoint store: .z1/checkpoints/index.json has a newer schemaVersion; this build cannot write it',
		)
	}

	async function capture(input: CaptureInput): Promise<CaptureReceipt> {
		try {
			await ensureRoot()
			const signing = await signer()
			const session = sessionDirectory(input.session ?? defaultSession)
			const abandoned = { flag: false }

			const work = withLock(async () => {
				const read = await readIndex(paths, signing)
				if (read.newer) throw newerError()
				const index = read.index
				const n = allocate(index)
				const declared = dedupeMutations(input.mutations)
				const tokens: string[] = []
				const modelNotes: string[] = []
				const files: CapturedPath[] = []
				let skipped = 0
				let copied = 0
				const stage = join(paths.tmp, `${String(n)}-${randomUUID().slice(0, 8)}`)
				await ensureDirectory(stage)

				/** A `move`'s destination: its bytes cannot be put back in C.4's order. */
				const recordMoveDestination = async (entry: CapturedPath, destination: string): Promise<void> => {
					const resolved = await resolveTarget(paths, destination)
					entry.to = resolved.relative
					const there = await stateOf(resolved.absolute, false)
					if (there.kind === 'absent') return
					entry.note = 'move-overwrite'
					entry.detail = `${resolved.relative} already existed; its bytes are not restorable`
					skipped += 1
					tokens.push('move-overwrite')
					return
				}

				const record = async (mutation: ToolMutation): Promise<void> => {
					const target = await resolveTarget(paths, mutation.path)
					const own = await ownStateReason(paths, target.absolute)
					if (own !== undefined) {
						skipped += 1
						tokens.push('forbidden')
						modelNotes.push(`${mutation.path} ${own}`)
						return
					}
					const state = await stateOf(target.absolute, false)
					if (state.kind === 'unknown') {
						// A directory (mkdir on an existing one changes nothing) or a
						// special file: nothing this store can promise to restore.
						skipped += 1
						return
					}
					const captured: CapturedPath = {
						path: target.relative,
						op: mutation.op,
						before: state,
						after: null,
						blob: null,
					}
					if (mutation.to !== undefined && mutation.op === 'move') {
						captured.to = mutation.to
					}
					if (state.kind === 'absent') {
						files.push(captured)
						if (mutation.op === 'move' && mutation.to !== undefined) {
							await recordMoveDestination(captured, mutation.to)
						}
						return
					}
					if (state.kind === 'symlink') {
						captured.note = 'symlink'
						captured.detail = 'a symbolic link is recorded, never recreated'
						files.push(captured)
						skipped += 1
						return
					}
					const size = state.size
					if (size > MAX_CAPTURE_BYTES) {
						// A rename costs nothing to undo, so a big move is entry-only;
						// a replacement of those bytes cannot be restored at all.
						if (mutation.op === 'move') {
							captured.note = 'entry-only'
							captured.detail = 'guarded by size and mtime, not a digest'
							files.push(captured)
							await recordMoveDestination(captured, mutation.to ?? '')
							return
						}
						captured.note = 'too-big'
						captured.detail = `${String(size)} bytes over the ${String(MAX_CAPTURE_BYTES)}-byte cap`
						files.push(captured)
						skipped += 1
						tokens.push('too-big')
						modelNotes.push(
							note(
								`1 file not captured (${mutation.path}, ${String(size)} bytes over the ${String(MAX_CAPTURE_BYTES)}-byte cap)`,
								'this call cannot be rewound for that file',
							),
						)
						return
					}
					if (copied + size > MAX_CALL_BYTES) {
						captured.note = 'too-big'
						captured.detail = `${String(copied + size)} bytes over the ${String(MAX_CALL_BYTES)}-byte call cap`
						files.push(captured)
						skipped += 1
						tokens.push('too-big')
						modelNotes.push(
							note(
								`${mutation.path} is over the ${String(MAX_CALL_BYTES)}-byte call cap`,
								'this call cannot be rewound for that file',
							),
						)
						return
					}
					const temporary = join(stage, `blob-${String(files.length)}`)
					const copy = await copyAndHash(target.absolute, temporary)
					copied += copy.size
					await ensureDirectory(join(paths.blobs, copy.sha256.slice(0, 2)))
					try {
						await rename(temporary, blobPath(paths, copy.sha256))
						index.bytes += copy.size
					} catch {
						// Identical bytes are one blob: the destination already had them.
						await unlink(temporary).catch(() => {})
					}
					captured.blob = copy.sha256
					captured.before = { ...state, sha256: copy.sha256 }
					files.push(captured)
					if (mutation.op === 'move' && mutation.to !== undefined) {
						await recordMoveDestination(captured, mutation.to)
					}
				}

				try {
					if (declared.length === 1 && declared[0]?.op === 'opaque') {
						tokens.push('opaque')
					} else if (declared.length > MAX_FILES_PER_CALL) {
						const sample = declared.slice(0, 3).map((mutation) => mutation.path).join(', ')
						tokens.push('too-many-files')
						modelNotes.push(
							note(
								`${String(declared.length)} files over the ${String(MAX_FILES_PER_CALL)}-file cap (${sample}, …)`,
								'this call is not rewindable',
							),
						)
					} else {
						for (const mutation of declared) {
							try {
								await record(mutation)
							} catch (error) {
								skipped += 1
								const detail = error instanceof Error ? error.message : String(error)
								const unaddressable = /ENAMETOOLONG|EINVAL|ELOOP/.test(detail)
								tokens.push(unaddressable ? 'path-too-long' : 'forbidden')
								modelNotes.push(
									unaddressable
										? note(
												`${mutation.path} cannot be addressed here`,
												'this call cannot be rewound for that file',
											)
										: note(`${mutation.path} ${detail}`, 'this call cannot be rewound for that file'),
								)
							}
						}
					}

					if (abandoned.flag) throw new CheckpointError('E_USAGE', 'capture abandoned')

					const manifest: CheckpointManifest = {
						schemaVersion: 1,
						n,
						session,
						runId: input.runId ?? '',
						owner: input.owner ?? 'main',
						turn: input.turn ?? 0,
						tool: input.tool,
						at: new Date().toISOString(),
						state: 'open',
						files,
						notes: [...tokens, ...modelNotes],
					}
					await writeManifest(stage, manifest, signing)
					await ensureDirectory(join(paths.root, session))
					await rename(stage, manifestDirectory(paths.root, session, n))
					index.entries.push(entryFromManifest(manifest))
					await writeIndex(paths, signing, index)
					return { n, tokens, modelNotes, files, skipped }
				} finally {
					await rm(stage, { recursive: true, force: true }).catch(() => {})
				}
			})

			const timer = budgetTimer(budgetMs, `capture exceeded ${String(budgetMs)} ms`)
			let done: Awaited<typeof work>
			try {
				done = await Promise.race([work, timer.promise])
			} catch (error) {
				abandoned.flag = true
				throw error
			} finally {
				timer.cancel()
			}
			return {
				n: done.n,
				state: 'open',
				captured: done.files.filter((file) => file.note === undefined).length,
				skipped: done.skipped,
				notes: done.modelNotes,
			}
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error)
			lastRefusal = detail
			log('warn', `checkpoint: not written (${detail}); this call is not rewindable`)
			return {
				n: undefined,
				state: 'skipped',
				captured: 0,
				skipped: 0,
				notes: [note(`not written (${detail})`, 'this call is not rewindable')],
				reason: detail,
			}
		}
	}

	async function finalize(n: number): Promise<void> {
		try {
			const signing = await signer()
			await withLock(async () => {
				const read = await readIndex(paths, signing)
				if (read.newer) throw newerError()
				const index = read.index
				const entry = index.entries.find(
					(candidate): candidate is CheckpointEntry => candidate.kind === 'checkpoint' && candidate.n === n,
				)
				if (entry === undefined) return
				const found = await readManifest(paths.root, signing, entry.session, n)
				if (!found.ok) {
					entry.unreadable = true
					await writeIndex(paths, signing, index)
					return
				}
				const manifest = found.manifest
				// A call that declared no path we could record (a cap, a shell call)
				// still ran: claiming `unchanged` would say it changed nothing when
				// the store simply cannot say.
				let changed =
					manifest.files.length === 0 &&
					(manifest.notes.includes('too-many-files') || manifest.notes.includes('opaque'))
				for (const file of manifest.files) {
					const current = await stateOf(join(paths.workspace, file.path), file.before.kind === 'file')
					file.after = current
					if (file.note === undefined && !sameState(file.before, current)) changed = true
				}
				manifest.state = changed ? 'committed' : 'unchanged'
				await writeManifest(manifestDirectory(paths.root, entry.session, n), manifest, signing)
				const refreshed = entryFromManifest(manifest)
				entry.state = manifest.state
				entry.files = refreshed.files
				entry.bytes = refreshed.bytes
				entry.skipped = refreshed.skipped
				entry.paths = refreshed.paths
				await retention(paths, index, limits, signing, log)
				await writeIndex(paths, signing, index)
			})
		} catch (error) {
			log(
				'warn',
				`checkpoint ${String(n)}: the after-image was not recorded (${error instanceof Error ? error.message : String(error)})`,
			)
		}
	}

	async function list(listOptions: { session?: string; all?: boolean } = {}): Promise<readonly IndexEntry[]> {
		const signing = await signer()
		const read = await readIndex(paths, signing)
		const entries = [...read.index.entries]
		const scoped =
			listOptions.all === true
				? entries
				: entries.filter((entry) => entry.session === (listOptions.session ?? defaultSession))
		return scoped.sort((left, right) => right.n - left.n)
	}

	async function describe(n: number): Promise<CheckpointDescription | undefined> {
		const signing = await signer()
		const read = await readIndex(paths, signing)
		const entry = read.index.entries.find((candidate) => candidate.n === n)
		if (entry === undefined) return undefined
		if (entry.kind === 'rewind') return { entry }
		const found = await readManifest(paths.root, signing, entry.session, n)
		return found.ok ? { entry, manifest: found.manifest } : { entry, problem: found.detail }
	}

	function context(signing: Signer): RewindContext {
		return {
			paths,
			signer: signing,
			readIndex: async () => await readIndex(paths, signing),
			withLock,
			log: (level, message) => {
				log(level, message)
			},
		}
	}

	async function plan(request: RewindRequest = {}): Promise<RewindPlan> {
		const signing = await signer()
		return await planRewind(context(signing), {
			...(request.from === undefined ? {} : { from: request.from }),
			...(request.session === undefined ? {} : { session: request.session }),
			mode: request.mode ?? 'default',
			defaultSession,
		})
	}

	async function apply(planned: RewindPlan, applyOptions: { dryRun?: boolean } = {}): Promise<RewindReport> {
		const signing = await signer()
		return await applyRewind(context(signing), planned, {
			dryRun: applyOptions.dryRun === true,
			defaultSession,
		})
	}

	async function prune(): Promise<PruneReport> {
		const signing = await signer()
		return await withLock(async () => {
			const read = await readIndex(paths, signing)
			if (read.newer) throw newerError()
			const report = await retention(paths, read.index, limits, signing, log)
			await writeIndex(paths, signing, read.index)
			return report
		})
	}

	async function sweep(): Promise<void> {
		try {
			const signing = await signer()
			await withLock(async () => {
				const read = await readIndex(paths, signing)
				if (read.newer) return
				await sweepUnlocked(paths, read.index, signing, log)
				await writeIndex(paths, signing, read.index)
			})
		} catch (error) {
			log('warn', `checkpoint store: sweep failed (${error instanceof Error ? error.message : String(error)})`)
		}
	}

	return {
		workspace: paths.workspace,
		root: paths.root,
		capture,
		finalize,
		list,
		describe,
		plan,
		apply,
		prune,
		sweep,
		lastRefusal: () => lastRefusal,
	}
}

/**
 * Retention (§B.7). `unchanged` goes first — it holds no bytes and no
 * information a user misses — then `undo` records older than the newest ten,
 * then the oldest `committed` entry. `open` is never evicted, and the store
 * never drops below `keepAtLeast`, so an undo always exists.
 *
 * Oldest-first is what keeps a rewind honest: a rewind is a suffix, so removing
 * the oldest checkpoint never orphans a newer one.
 */
async function retention(
	paths: StorePaths,
	index: CheckpointIndex,
	limits: RetentionLimits,
	signing: Signer,
	log: CheckpointLog,
): Promise<PruneReport> {
	let evicted = 0
	let unchanged = 0
	let overCap = 0

	const live = (): CheckpointEntry[] =>
		index.entries.filter((entry): entry is CheckpointEntry => entry.kind === 'checkpoint')

	const overBudget = (): boolean => {
		const entries = live()
		if (entries.length > limits.maxTotal) return true
		if (index.bytes > limits.maxBytes) return true
		const perSession = new Map<string, number>()
		for (const entry of entries) perSession.set(entry.session, (perSession.get(entry.session) ?? 0) + 1)
		for (const total of perSession.values()) if (total > limits.maxPerSession) return true
		return false
	}

	for (;;) {
		if (live().length <= limits.keepAtLeast) break
		if (!overBudget()) break
		const candidate = pickEviction(live(), index)
		if (candidate === undefined) break
		const position = index.entries.findIndex((entry) => entry.n === candidate.n)
		if (position < 0) break
		index.entries.splice(position, 1)
		await removeManifest(manifestDirectory(paths.root, candidate.session, candidate.n))
		await rm(manifestDirectory(paths.root, candidate.session, candidate.n), { recursive: true, force: true }).catch(() => {})
		evicted += 1
		if (candidate.state === 'unchanged') unchanged += 1
		else overCap += 1
		await sweepUnlocked(paths, index, signing, log)
	}
	return {
		evicted,
		unchanged,
		overCap,
		remaining: live().length,
		bytes: index.bytes,
		notes: [`pruned ${String(evicted)} (${String(unchanged)} unchanged, ${String(overCap)} over the cap)`],
	}
}

/** Which checkpoint goes next, in §B.7's order. `undefined` means "nothing may". */
function pickEviction(
	live: readonly CheckpointEntry[],
	index: CheckpointIndex,
): CheckpointEntry | undefined {
	const evictable = live.filter((entry) => entry.state !== 'open')
	if (evictable.length === 0) return undefined
	const byNumber = (left: CheckpointEntry, right: CheckpointEntry): number => left.n - right.n
	const unchanged = evictable.filter((entry) => entry.state === 'unchanged').sort(byNumber)
	if (unchanged[0] !== undefined) return unchanged[0]
	const rewinds = index.entries.filter((entry) => entry.kind === 'rewind').sort((left, right) => right.n - left.n)
	const kept = new Set(rewinds.slice(0, 10).map((entry) => entry.n))
	const undone = evictable.filter((entry) => entry.state === 'undo' && !kept.has(entry.n)).sort(byNumber)
	if (undone[0] !== undefined) return undone[0]
	const committed = evictable.filter((entry) => entry.state === 'committed' || entry.state === 'failed').sort(byNumber)
	return committed[0]
}

/**
 * The sweeper (§B.6): delete stale `tmp/` directories, delete a checkpoint
 * directory no index entry names, delete blobs no live manifest references, and
 * recompute `bytes` from a walk. It never throws — a failure is one warning,
 * because a sweeper that fails a call would defeat the point of having one.
 */
async function sweepUnlocked(
	paths: StorePaths,
	index: CheckpointIndex,
	signing: Signer,
	log: CheckpointLog,
): Promise<void> {
	try {
		const cutoff = Date.now() - STALE_TMP_MS
		let staged: string[] = []
		try {
			staged = await readdir(paths.tmp)
		} catch {
			staged = []
		}
		for (const name of staged) {
			const directory = join(paths.tmp, name)
			try {
				const info = await stat(directory)
				if (info.mtimeMs < cutoff) await rm(directory, { recursive: true, force: true })
			} catch {
				// Already gone.
			}
		}

		const named = new Set<string>()
		for (const entry of index.entries) {
			if (entry.kind === 'checkpoint') named.add(`${entry.session}\u0000${String(entry.n)}`)
		}
		let sessions: string[] = []
		try {
			sessions = (await readdir(paths.root, { withFileTypes: true }))
				.filter((entry) => entry.isDirectory() && entry.name !== 'blobs' && entry.name !== 'tmp')
				.map((entry) => entry.name)
		} catch {
			sessions = []
		}
		for (const session of sessions) {
			let numbers: string[] = []
			try {
				numbers = (await readdir(join(paths.root, session))).filter((name) => /^\d+$/.test(name))
			} catch {
				numbers = []
			}
			for (const number of numbers) {
				if (named.has(`${session}\u0000${String(Number(number))}`)) continue
				// Only a lock holder writes there, so a directory no entry names is
				// an uncommitted leftover and never a live checkpoint.
				await rm(join(paths.root, session, number), { recursive: true, force: true }).catch(() => {})
			}
		}

		// Blobs: keep exactly what a live manifest names. A manifest that cannot be
		// read keeps its blobs, because dropping them would turn an unreadable
		// checkpoint into an unrestorable one.
		const referenced = new Set<string>()
		for (const entry of index.entries) {
			if (entry.kind !== 'checkpoint') continue
			const found = await readManifest(paths.root, signing, entry.session, entry.n)
			if (!found.ok) continue
			for (const file of found.manifest.files) if (file.blob !== null) referenced.add(file.blob)
		}
		let shards: string[] = []
		try {
			shards = (await readdir(paths.blobs, { withFileTypes: true }))
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name)
		} catch {
			shards = []
		}
		for (const shard of shards) {
			let names: string[] = []
			try {
				names = await readdir(join(paths.blobs, shard))
			} catch {
				names = []
			}
			for (const name of names) {
				if (referenced.has(name)) continue
				await unlink(join(paths.blobs, shard, name)).catch(() => {})
			}
		}
		index.bytes = await blobBytesOnDisk(paths)
	} catch (error) {
		log('warn', `checkpoint store: sweep failed (${error instanceof Error ? error.message : String(error)})`)
	}
}
