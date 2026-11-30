/**
 * Rewind: plan first, then apply — never the other way round.
 *
 * `planRewind` writes nothing at all. It reads the index and the manifests and
 * returns the same verdict every surface prints, which is the only way
 * `z1 rewind --dry-run`, the console's `/rewind` and the command itself can
 * agree without three copies of the rules (ZCode's `evaluateRewindTarget`,
 * applied to files).
 *
 * A rewind is a **suffix undo**: `z1 rewind n` restores the workspace to the
 * state it had immediately before checkpoint `n`, by applying `last … n`. That
 * is the only operation whose result is a state the workspace actually had.
 * Per path the merge is the whole rule — `expected` is the after-image of the
 * highest checkpoint that touched the path, `restore` is the before-image of the
 * lowest — which is why a hand edit is detectable at all: the current bytes are
 * compared with what the last call left behind, not with a guess.
 *
 * It is **all or nothing**: a row the plan cannot prove is a row the apply does
 * not touch, so a refusal writes no byte and a half-restored tree cannot
 * happen. The bytes are the contract — no decode, no newline translation — and
 * every restored file is re-hashed after it is written (`E_VERIFY`), because a
 * store that reports a restore it could not prove is worse than one that fails.
 *
 * Containment is re-applied here rather than inherited from the signature: a
 * manifest is signed, but a signature fixes where the bytes were captured and
 * cannot see a junction that appeared since, so every target is re-resolved
 * through the capture path's own guard before the first byte lands
 * (`E_FORBIDDEN`).
 *
 * @module @z1/checkpoints/rewind
 */

import { mkdir, rename, rmdir, unlink } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'

import { digestFile, readBlob, sameState, stateOf, writeOver } from './files.js'
import { allocate, writeIndex, type IndexRead } from './index-file.js'
import { readManifest } from './manifest.js'
import { ownStateReason, resolveTarget, type StorePaths } from './paths.js'
import type { Signer } from './signing.js'
import {
	CheckpointError,
	type CapturedPath,
	type CheckpointManifest,
	type RewindMode,
	type RewindPlan,
	type RewindRefusal,
	type RewindReport,
	type RewindRow,
} from './types.js'

/** What a plan needs from the store: its paths, its signing key, one lock. */
export interface RewindContext {
	paths: StorePaths
	signer: Signer
	readIndex(): Promise<IndexRead>
	withLock<T>(body: () => Promise<T>): Promise<T>
	log?: (level: 'warn', message: string) => void
}

export interface PlanInput {
	/** The checkpoint to undo to; omitted means "the newest one of my session". */
	from?: number
	/** An explicit session (`--session`), which makes the act explicit. */
	session?: string
	mode: RewindMode
	/** The session the caller belongs to, used by the no-argument form. */
	defaultSession: string
}

function refusal(code: string, message: string, hints: readonly string[]): RewindRefusal {
	return { code, message, hints: [...hints] }
}

function emptyPlan(mode: RewindMode): RewindPlan {
	return {
		ok: false,
		from: 0,
		to: 0,
		mode,
		sessions: [],
		entries: [],
		rows: [],
		safe: [],
		unsafe: [],
		ignored: [],
	}
}

/** `rewind · checkpoint 9` / `rewind · checkpoints 9–7`. */
export function label(from: number, to: number): string {
	return from === to
		? `rewind · checkpoint ${String(from)}`
		: `rewind · checkpoints ${String(to)}–${String(from)}`
}

/**
 * The absolute path a recorded path may be written to, contained once more.
 *
 * Capture resolves every declared path through `resolveTarget`; a rewind must
 * not be the one writer that skips it. A signature proves where the bytes were
 * captured and nothing about the tree they land in, so a manifest naming
 * `../../outside.txt` — or a `proj` that became `mklink /J proj C:\…\.ssh`
 * after the checkpoint — would otherwise be joined onto the workspace and
 * written through. `resolveTarget` re-realpaths the parent here for the same
 * reason it does at capture; a path this build could not have recorded is
 * refused rather than normalised, because a manifest names a workspace-relative
 * path or it is not a manifest.
 */
async function rewindTarget(paths: StorePaths, recorded: string): Promise<string> {
	if (isAbsolute(recorded) || recorded.split(/[/\\]/).includes('..')) {
		throw new CheckpointError('E_FORBIDDEN', `${recorded} is outside the workspace`)
	}
	return (await resolveTarget(paths, recorded)).absolute
}

/** One path, merged across the whole range: what to undo, and what proves it. */
interface Merged {
	path: string
	/** The highest checkpoint that touched the path: what should be there now. */
	expected: CapturedPath
	high: number
	/** The lowest: what should be there after the undo. */
	restore: CapturedPath
	low: number
}

/**
 * Build the plan. Writes nothing: no index update, no sweeper, no lock — a plan
 * is a read, so it is safe to print, safe to run twice, and safe to build while
 * another z1 holds the store.
 */
export async function planRewind(ctx: RewindContext, input: PlanInput): Promise<RewindPlan> {
	const plan = emptyPlan(input.mode)
	let read: IndexRead
	try {
		read = await ctx.readIndex()
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error)
		return {
			...plan,
			refusal: refusal(
				error instanceof CheckpointError ? error.code : 'E_CHECKPOINT_UNREADABLE',
				`rewind · the checkpoint store is unreadable · ${detail}`,
				['nothing was changed'],
			),
		}
	}
	if (read.newer) {
		return {
			...plan,
			refusal: refusal('E_CHECKPOINT_NEWER', 'rewind · this checkpoint store was written by a newer z1', [
				'.z1/checkpoints/index.json has a newer schemaVersion; this build reads 1',
				'nothing was changed',
			]),
		}
	}

	const checkpoints = read.index.entries.filter((entry) => entry.kind === 'checkpoint')
	if (checkpoints.length === 0) {
		return {
			...plan,
			refusal: refusal('E_USAGE', 'rewind · no checkpoints in this workspace yet', [
				'a checkpoint is written before every write, edit, apply_patch, mkdir and move',
			]),
		}
	}
	const live = checkpoints.filter((entry) => entry.state !== 'undo')
	if (live.length === 0) {
		return {
			...plan,
			refusal: refusal('E_USAGE', 'rewind · every checkpoint in this workspace has been undone already', [
				'a rewind is not reversible; there is nothing older to undo',
			]),
		}
	}

	let from: number
	if (input.from === undefined) {
		const newest = live.reduce((best, entry) => (entry.n > best.n ? entry : best))
		if (newest.session !== input.defaultSession) {
			// The no-argument form must never reach another chat's work: the person
			// typed "undo" about the session they are in.
			return {
				...plan,
				refusal: refusal(
					'E_USAGE',
					`rewind · the newest checkpoint (${String(newest.n)}) belongs to session "${newest.session}", not this one ("${input.defaultSession}")`,
					[`z1 rewind ${String(newest.n)} --session ${newest.session}   restore it anyway`],
				),
			}
		}
		from = newest.n
	} else {
		from = input.from
		const named = checkpoints.find((entry) => entry.n === from)
		if (named === undefined) {
			return {
				...plan,
				refusal: refusal('E_USAGE', `rewind · there is no checkpoint ${String(from)}`, [
					'z1 checkpoints list shows the checkpoints this workspace has',
				]),
			}
		}
		if (named.state === 'undo') {
			return {
				...plan,
				refusal: refusal('E_USAGE', `rewind · checkpoint ${String(from)} was already undone`, [
					'a rewind is not reversible, and re-running it would restore bytes it already replaced',
				]),
			}
		}
	}

	const range = live.filter((entry) => entry.n >= from).sort((left, right) => right.n - left.n)
	const to = range[0]?.n ?? from
	plan.from = from
	plan.to = to
	plan.entries = range.map((entry) => entry.n)
	const sessions: string[] = []
	for (const entry of range) if (!sessions.includes(entry.session)) sessions.push(entry.session)
	plan.sessions = sessions

	const manifests = new Map<number, CheckpointManifest>()
	for (const entry of range) {
		const found = await readManifest(ctx.paths.root, ctx.signer, entry.session, entry.n)
		if (!found.ok) {
			const message =
				found.reason === 'unverified'
					? `rewind · checkpoint ${String(entry.n)} is not signed by this machine`
					: found.reason === 'newer'
						? `rewind · checkpoint ${String(entry.n)} was written by a newer z1`
						: `rewind · checkpoint ${String(entry.n)} is unreadable (${found.detail})`
			return {
				...plan,
				refusal: refusal(
					found.reason === 'unverified' ? 'E_UNVERIFIED' : 'E_UNREADABLE',
					`${message} · nothing was changed`,
					['a rewind is all or nothing, so one unreadable checkpoint blocks the range'],
				),
			}
		}
		manifests.set(entry.n, found.manifest)
	}

	const merged = new Map<string, Merged>()
	for (const entry of range) {
		const manifest = manifests.get(entry.n)
		if (manifest === undefined) continue
		for (const file of manifest.files) {
			const existing = merged.get(file.path)
			if (existing === undefined) {
				merged.set(file.path, {
					path: file.path,
					expected: file,
					high: entry.n,
					restore: file,
					low: entry.n,
				})
				continue
			}
			existing.restore = file
			existing.low = entry.n
		}
	}

	const rows: RewindRow[] = []
	for (const path of [...merged.keys()].sort()) {
		const entry = merged.get(path)
		if (entry === undefined) continue
		rows.push(await classify(ctx, entry))
	}

	// `opaque` entries (a shell call) name no path, so they become an explicit
	// row saying a rewind cannot pretend their effects are restorable.
	for (const entry of range) {
		if (!entry.notes.includes('opaque')) continue
		plan.ignored.push({
			path: '',
			action: 'none',
			verdict: 'opaque',
			entry: entry.n,
			reason: `checkpoint ${String(entry.n)} was a shell call; its file changes cannot be restored`,
		})
	}

	// A checkpoint that recorded no paths (over the file cap) is not ignorable:
	// the call changed files this store cannot name, so a rewind across it would
	// report a restore it cannot prove.
	for (const entry of range) {
		if (!entry.notes.includes('too-many-files')) continue
		rows.push({
			path: '',
			action: 'none',
			verdict: 'not-restorable',
			entry: entry.n,
			reason: `checkpoint ${String(entry.n)} recorded no paths (over the 32-file cap); its changes cannot be restored`,
		})
	}

	plan.rows = rows
	const unsafe: RewindRow[] = []
	for (const row of rows) {
		if (row.verdict === 'modified' || row.verdict === 'unverifiable') {
			if (input.mode === 'force') {
				row.forced = true
				plan.safe.push(row)
				continue
			}
			if (input.mode === 'keep-modified') {
				row.skipped = true
				plan.safe.push(row)
				continue
			}
			unsafe.push(row)
			continue
		}
		if (row.verdict === 'safe' || row.verdict === 'unchanged' || row.verdict === 'interrupted') {
			plan.safe.push(row)
			continue
		}
		unsafe.push(row)
	}
	plan.unsafe = unsafe
	plan.ok = unsafe.length === 0

	if (!plan.ok) {
		const blocking = unsafe.filter((row) => row.verdict === 'modified' || row.verdict === 'unverifiable')
		const first = blocking[0] ?? unsafe[0]
		const hints: string[] = []
		if (blocking.length > 0) {
			hints.push(
				`${String(unsafe.length)} of ${String(rows.length)} files cannot be restored, so nothing was changed: a rewind is all or nothing.`,
			)
			if (first !== undefined) {
				const rest = rows.length - unsafe.length
				hints.push(`--keep-modified  restore the other ${String(rest)} and leave ${first.path} as it is`)
				hints.push(`--force          overwrite ${first.path} with the bytes checkpoint ${String(first.entry)} recorded`)
			}
			hints.push('--dry-run        print this plan and stop')
		} else if (first !== undefined) {
			hints.push(first.path === '' ? `${first.reason ?? first.verdict}` : `${first.path} cannot be restored: ${first.reason ?? first.verdict}`)
			hints.push('no flag overrides this row; nothing was changed')
		}
		plan.refusal = refusal(
			unsafe.some((row) => row.verdict === 'forbidden') ? 'E_FORBIDDEN' : 'E_MODIFIED',
			`${label(from, to)} · nothing was changed`,
			hints,
		)
	}

	return plan
}

/**
 * Classify one merged path against the bytes on disk.
 *
 * `lstat` never follows a final link, so a symbolic link is one case here rather
 * than an accident elsewhere, and a regular file is digested before it is
 * compared: the recorded after-image is the guard, not the mtime (§A.5).
 */
async function classify(ctx: RewindContext, entry: Merged): Promise<RewindRow> {
	const row: RewindRow = { path: entry.path, action: 'none', verdict: 'unchanged', entry: entry.high }
	let target: string
	try {
		target = await rewindTarget(ctx.paths, entry.path)
	} catch (error) {
		row.verdict = 'forbidden'
		row.reason = error instanceof Error ? error.message : String(error)
		return row
	}
	const own = await ownStateReason(ctx.paths, target)
	if (own !== undefined) {
		row.verdict = 'forbidden'
		row.reason = own
		return row
	}

	const restore = entry.restore
	if (restore.note !== undefined && restore.note !== 'entry-only') {
		row.verdict = 'not-restorable'
		row.reason = restore.detail ?? restore.note
		return row
	}

	const before = restore.before
	const current = await stateOf(target, true)

	if (before.kind === 'file') {
		row.blob = restore.blob
		row.size = before.size
		row.mode = before.mode
		row.mtimeMs = before.mtimeMs
		if (restore.op === 'move' && restore.to !== undefined) {
			row.action = 'rename'
			row.from = restore.to
			return await classifyMove(ctx, row, entry, current, restore.to)
		}
		row.action = 'restore'
		row.guard = restore.blob === null ? 'size-and-mtime' : 'digest'
		if (sameState(current, before)) {
			row.verdict = 'unchanged'
			row.action = 'none'
			return row
		}
		const expected = entry.expected.after
		if (expected === null) {
			row.verdict = 'interrupted'
			row.reason = `checkpoint ${String(entry.high)} never finished, so its after-image was not recorded`
			return row
		}
		if (sameState(current, expected)) {
			row.verdict = 'safe'
			return row
		}
		if (current.kind === 'absent') {
			row.verdict = 'modified'
			row.reason = `missing since checkpoint ${String(entry.high)}; checkpoint ${String(entry.low)} recorded its bytes`
			return row
		}
		if (current.kind === 'file' && expected.kind === 'file') {
			if (current.sha256 !== undefined) row.current = current.sha256.slice(0, 8)
			if (expected.sha256 !== undefined) row.expected = expected.sha256.slice(0, 8)
		}
		row.verdict = 'modified'
		row.reason =
			row.current !== undefined && row.expected !== undefined
				? `modified since checkpoint ${String(entry.high)} (sha256 ${row.current}, expected ${row.expected})`
				: `modified since checkpoint ${String(entry.high)}`
		return row
	}

	if (before.kind === 'absent') {
		row.action = restore.op === 'mkdir' ? 'rmdir' : 'delete'
		if (current.kind === 'absent') {
			row.verdict = 'unchanged'
			row.action = 'none'
			return row
		}
		const expected = entry.expected.after
		if (expected === null) {
			row.verdict = 'unverifiable'
			row.reason = `checkpoint ${String(entry.high)} never finished, so what it created cannot be verified`
			return row
		}
		if (sameState(current, expected)) {
			row.verdict = 'safe'
			return row
		}
		row.verdict = 'modified'
		row.reason = `modified since checkpoint ${String(entry.high)}`
		return row
	}

	row.verdict = 'not-restorable'
	row.reason =
		before.kind === 'symlink'
			? 'a symbolic link is not recreated here (§E.4)'
			: 'the before-image cannot be read'
	return row
}

/**
 * A `move`: the undo is a rename back, so the guard is on the *destination* —
 * the source path is empty by design. An entry-only record (a 2 GiB file the
 * store refused to copy) is guarded by `{size, mtimeMs}` instead of a digest,
 * and the row says so.
 */
async function classifyMove(
	ctx: RewindContext,
	row: RewindRow,
	entry: Merged,
	current: Awaited<ReturnType<typeof stateOf>>,
	destination: string,
): Promise<RewindRow> {
	const before = entry.restore.before
	if (before.kind !== 'file') {
		row.verdict = 'not-restorable'
		row.reason = 'the moved source has no recorded bytes'
		return row
	}
	let here: Awaited<ReturnType<typeof stateOf>>
	try {
		here = await stateOf(await rewindTarget(ctx.paths, destination), entry.restore.blob !== null)
	} catch (error) {
		row.verdict = 'forbidden'
		row.reason = error instanceof Error ? error.message : String(error)
		return row
	}
	if (current.kind === 'file' && here.kind === 'absent') {
		row.verdict = 'unchanged'
		row.action = 'none'
		return row
	}
	if (here.kind === 'absent') {
		row.verdict = 'modified'
		row.reason = `neither ${row.path} nor ${destination} holds the recorded bytes`
		return row
	}
	const matched =
		entry.restore.blob === null
			? here.kind === 'file' && here.size === before.size && here.mtimeMs === before.mtimeMs
			: sameState(here, before)
	if (matched) {
		row.verdict = 'safe'
		row.guard = entry.restore.blob === null ? 'size-and-mtime' : 'digest'
		return row
	}
	row.verdict = 'modified'
	row.reason = `modified since checkpoint ${String(entry.high)}`
	return row
}

export interface ApplyOptions {
	/** Print the plan and stop; the report describes what *would* happen. */
	dryRun: boolean
	/** The session a rewind record is filed under. */
	defaultSession: string
}

/**
 * Apply a plan. All or nothing: a plan that is not `ok` writes nothing, and
 * every blob is verified before the first byte is written, so a corrupted
 * artefact cannot leave half a tree restored.
 */
export async function applyRewind(
	ctx: RewindContext,
	plan: RewindPlan,
	options: ApplyOptions,
): Promise<RewindReport> {
	const report: RewindReport = {
		ok: false,
		plan,
		restored: [],
		deleted: [],
		renamed: [],
		unchanged: [],
		skipped: [],
		forced: [],
		dryRun: options.dryRun,
	}
	if (!plan.ok) {
		report.refusal = plan.refusal ?? refusal('E_MODIFIED', `${label(plan.from, plan.to)} · nothing was changed`, [])
		return report
	}

	for (const row of plan.safe) {
		if (row.verdict === 'unchanged') report.unchanged.push(row.path)
		if (row.skipped === true) report.skipped.push({ path: row.path, reason: row.reason ?? 'modified since the checkpoint' })
		if (row.forced === true) report.forced.push(row.path)
	}

	const work = plan.safe.filter(
		(row) => row.verdict !== 'unchanged' && row.skipped !== true && row.action !== 'none',
	)

	// Prove every blob before writing anything: a rewind that discovers a bad
	// blob halfway through would have replaced half the tree.
	for (const row of work) {
		if (row.action !== 'restore' || row.blob === undefined || row.blob === null) continue
		try {
			await readBlob(ctx.paths, row.blob, row.size ?? 0)
		} catch (error) {
			report.refusal = refusal('E_BLOB', `${label(plan.from, plan.to)} · nothing was changed`, [
				error instanceof Error ? error.message : String(error),
			])
			return report
		}
	}

	// Where each row may write, contained before the first byte lands. The plan
	// ran the same guard, but only this pass is certain what the tree looks like
	// now — a junction swapped in since the plan is exactly the case it misses —
	// and `resolveTarget` returns the parent's *real* path, so the writes below
	// never traverse the junction at all.
	const places = new Map<RewindRow, { target: string; from: string | undefined }>()
	for (const row of work) {
		try {
			places.set(row, {
				target: await rewindTarget(ctx.paths, row.path),
				from: row.from === undefined ? undefined : await rewindTarget(ctx.paths, row.from),
			})
		} catch (error) {
			report.refusal = refusal('E_FORBIDDEN', `${label(plan.from, plan.to)} · nothing was changed`, [
				error instanceof Error ? error.message : String(error),
			])
			return report
		}
	}
	/** The preflight above resolved every row in `work`; a miss is a bug here. */
	const at = (row: RewindRow): { target: string; from: string | undefined } => {
		const place = places.get(row)
		if (place === undefined) throw new Error(`rewind: ${row.path} was not contained`)
		return place
	}

	if (options.dryRun) {
		report.ok = true
		for (const row of work) {
			if (row.action === 'delete' || row.action === 'rmdir') report.deleted.push(row.path)
			else if (row.action === 'rename') report.renamed.push(row.path)
			else report.restored.push(row.path)
		}
		return report
	}

	return await ctx.withLock(async () => {
		const read = await ctx.readIndex()
		if (read.newer) {
			report.refusal = refusal('E_CHECKPOINT_NEWER', `${label(plan.from, plan.to)} · nothing was changed`, [
				'this checkpoint store was written by a newer z1',
			])
			return report
		}
		const index = read.index

		// C.4's order: directories first (shallowest), then files, deletions,
		// empty directories (deepest), then rename-backs.
		const directoryRows = work
			.filter((row) => row.action === 'mkdir')
			.sort((left, right) => depth(left.path) - depth(right.path))
		for (const row of directoryRows) {
			await mkdir(at(row).target, { recursive: true })
			report.restored.push(row.path)
		}

		const restoreRows = work
			.filter((row) => row.action === 'restore')
			.sort((left, right) => depth(left.path) - depth(right.path))
		for (const row of restoreRows) {
			if (row.blob === undefined || row.blob === null) {
				report.skipped.push({ path: row.path, reason: 'no recorded bytes' })
				continue
			}
			const target = at(row).target
			const bytes = await readBlob(ctx.paths, row.blob, row.size ?? 0)
			await mkdir(dirname(target), { recursive: true })
			await writeOver(target, bytes, row.mode ?? '0644', row.mtimeMs ?? Date.now())
			const proof = await digestFile(target)
			if (proof !== row.blob) {
				report.refusal = refusal(
					'E_VERIFY',
					`${label(plan.from, plan.to)} · ${row.path} did not restore byte-identically`,
					[`sha256 ${proof.slice(0, 12)} after writing, expected ${row.blob.slice(0, 12)}`],
				)
				return report
			}
			report.restored.push(row.path)
		}

		for (const row of work.filter((item) => item.action === 'delete')) {
			await unlink(at(row).target).catch((error: unknown) => {
				report.skipped.push({
					path: row.path,
					reason: (error as { code?: string }).code ?? 'cannot delete',
				})
			})
			report.deleted.push(row.path)
		}

		const removals = work
			.filter((row) => row.action === 'rmdir')
			.sort((left, right) => depth(right.path) - depth(left.path))
		for (const row of removals) {
			try {
				await rmdir(at(row).target)
				report.deleted.push(row.path)
			} catch {
				report.skipped.push({ path: row.path, reason: 'the directory is not empty' })
			}
		}

		for (const row of work.filter((item) => item.action === 'rename')) {
			const destination = at(row).from
			if (destination === undefined) continue
			const target = at(row).target
			const there = await stateOf(destination, row.blob !== null && row.blob !== undefined)
			const matched =
				row.blob === null || row.blob === undefined
					? there.kind === 'file' && there.size === row.size && there.mtimeMs === row.mtimeMs
					: sameState(there, {
							kind: 'file',
							sha256: row.blob,
							size: row.size ?? 0,
							mode: row.mode ?? '0644',
							mtimeMs: row.mtimeMs ?? 0,
						})
			if (!matched) {
				report.skipped.push({ path: row.path, reason: `${row.from} changed since the checkpoint` })
				continue
			}
			await mkdir(dirname(target), { recursive: true })
			await rename(destination, target)
			if (row.blob !== null && row.blob !== undefined) {
				const proof = await digestFile(target)
				if (proof !== row.blob) {
					report.refusal = refusal(
						'E_VERIFY',
						`${label(plan.from, plan.to)} · ${row.path} did not restore byte-identically`,
						[`sha256 ${proof.slice(0, 12)} after the rename, expected ${row.blob.slice(0, 12)}`],
					)
					return report
				}
			}
			report.renamed.push(row.path)
		}

		const changed = report.restored.length + report.deleted.length + report.renamed.length
		if (changed > 0) {
			const record = allocate(index)
			index.entries.push({
				kind: 'rewind',
				n: record,
				session: options.defaultSession,
				at: new Date().toISOString(),
				range: [Math.min(plan.from, plan.to), Math.max(plan.from, plan.to)],
				restored: report.restored.length,
				deleted: report.deleted.length,
				skipped: report.skipped.length,
				forced: report.forced.length,
			})
			await writeIndex(ctx.paths, ctx.signer, index)
			// Second write: applied entries are marked undone. A crash between the
			// two is resolved by re-planning, which is why there is no journal.
			const applied = new Set(plan.entries)
			for (const entry of index.entries) {
				if (entry.kind === 'checkpoint' && applied.has(entry.n)) entry.state = 'undo'
			}
			await writeIndex(ctx.paths, ctx.signer, index)
		}
		report.ok = report.refusal === undefined
		return report
	})
}

function depth(path: string): number {
	return path.split('/').length
}

