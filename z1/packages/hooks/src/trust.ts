/**
 * The trust record behind the workspace `hooks.json`.
 *
 * A workspace file can start commands, so it runs only when the person said so:
 * `Z1_TRUST_CONFIG=1`, or `z1 hooks trust` recorded the sha256 of the file's
 * **canonical** JSON beside `tools.json`, in `$XDG_CONFIG_HOME/z1/trust.json`
 * (else `~/.config/z1/trust.json`, override `Z1_TRUST_FILE`).
 *
 * The digest is of `JSON.stringify` with object keys sorted recursively — that
 * is *semantic* identity, so reformatting the file keeps trust and adding a
 * command loses it. A `git pull` can rewrite `hooks.json` after a person trusted
 * the directory, and carrying trust across that change is the attack the digest
 * exists to stop; that is also why a changed file is a distinct state from an
 * untrusted one — the first means "someone edited this", the second means "you
 * never agreed to this directory".
 *
 * The store is written the way `tools.json` is: a temp file and a `renameSync`,
 * with the last-good snapshot kept in memory, so a reader never sees half a
 * document. A corrupt or unreadable store is reported and treated as **empty**:
 * it can never silently re-trust anything.
 *
 * The store is a *record*, not a capability: nothing here decides that a hook
 * may run, only whether a file's bytes are the ones a person accepted.
 *
 * @module @z1/hooks/trust
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'

/** The only store version this host writes. */
export const TRUST_FILE_SCHEMA_VERSION = 1

/** One recorded file: the digest of its canonical JSON, and when it was recorded. */
export interface HookTrustRecord {
	readonly digest: string
	readonly at: number
}

/** The whole store. Keyed by the absolute workspace, so a record names its directory. */
export interface HookTrustStore {
	readonly schemaVersion: number
	readonly hooks: Readonly<Record<string, HookTrustRecord>>
}

/** What a workspace file's digest means for this process (§A.5). */
export type HookTrustState = 'trusted' | 'changed' | 'untrusted'

/** `$Z1_TRUST_FILE`, else `$XDG_CONFIG_HOME/z1/trust.json`, else `~/.config/z1/trust.json`. */
export function hooksTrustPath(env: Record<string, string | undefined> = process.env): string {
	const explicit = env['Z1_TRUST_FILE']?.trim()
	if (explicit !== undefined && explicit !== '') return resolve(explicit)
	const xdg = env['XDG_CONFIG_HOME']?.trim()
	const base = xdg === undefined || xdg === '' ? resolve(homedir(), '.config') : resolve(xdg)
	return resolve(base, 'z1', 'trust.json')
}

/**
 * `JSON.stringify` with object keys sorted at every level.
 *
 * Arrays keep their order — a hook array's order is behaviour, not formatting —
 * while an object's key order is not, which is the whole reason the digest is
 * computed over this rather than over the file's bytes.
 */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(canonicalise(value))
}

function canonicalise(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((entry) => canonicalise(entry))
	if (typeof value !== 'object' || value === null) return value
	const copy: Record<string, unknown> = {}
	for (const key of Object.keys(value as Record<string, unknown>).sort()) {
		copy[key] = canonicalise((value as Record<string, unknown>)[key])
	}
	return copy
}

/** sha256 of {@link canonicalJson}, as 64 lowercase hex characters. */
export function hookConfigDigest(document: unknown): string {
	return createHash('sha256').update(canonicalJson(document), 'utf8').digest('hex')
}

/**
 * The last store each path was successfully read from or written to.
 *
 * Kept per path because a process may hold a workspace store and a test's
 * `Z1_TRUST_FILE` at once; nothing is shared between them.
 */
const lastGood = new Map<string, HookTrustStore>()

export interface ReadTrustStoreResult {
	readonly store: HookTrustStore
	/** One line, prefixed `hooks: `, when the file exists but could not be used. */
	readonly warning?: string
}

/** Read the store; a missing file is an empty store, a corrupt one is empty plus a line. */
export function readTrustStore(path: string = hooksTrustPath()): ReadTrustStoreResult {
	if (!existsSync(path)) return { store: emptyStore() }
	let text: string
	try {
		text = readFileSync(path, 'utf8')
	} catch (error) {
		return {
			store: lastGood.get(path) ?? emptyStore(),
			warning: `hooks: "${path}" could not be read (${messageOf(error)}); no workspace hooks file is trusted`,
		}
	}
	let raw: unknown
	try {
		raw = JSON.parse(text) as unknown
	} catch (error) {
		return {
			store: lastGood.get(path) ?? emptyStore(),
			warning: `hooks: "${path}" is not valid JSON: ${messageOf(error)}; no workspace hooks file is trusted`,
		}
	}
	const store = asStore(raw)
	if (store === undefined) {
		return {
			store: lastGood.get(path) ?? emptyStore(),
			warning: `hooks: "${path}" is not a trust store; no workspace hooks file is trusted`,
		}
	}
	lastGood.set(path, store)
	return { store }
}

/**
 * Whether the workspace file at `workspace` may run its commands.
 *
 * `document` is the parsed file: the digest is semantic, so the same file
 * reformatted answers `trusted` and one added hook answers `changed`.
 */
export function checkHookTrust(input: {
	workspace: string
	document: unknown
	trustPath?: string
}): HookTrustState {
	const path = input.trustPath ?? hooksTrustPath()
	const { store } = readTrustStore(path)
	const record = store.hooks[resolve(input.workspace)]
	if (record === undefined) return 'untrusted'
	return record.digest === hookConfigDigest(input.document) ? 'trusted' : 'changed'
}

/**
 * Record `document` as the trusted content of `workspace`.
 *
 * The write is a temp file plus a rename in the same directory, so a reader
 * either sees the previous store or the new one — never a half-written file the
 * next `check` would call corrupt.
 */
export function recordHookTrust(input: {
	workspace: string
	document: unknown
	trustPath?: string
	now?: number
}): HookTrustRecord {
	const path = input.trustPath ?? hooksTrustPath()
	const { store } = readTrustStore(path)
	const record: HookTrustRecord = {
		digest: hookConfigDigest(input.document),
		at: input.now ?? Date.now(),
	}
	const next: HookTrustStore = {
		schemaVersion: TRUST_FILE_SCHEMA_VERSION,
		hooks: { ...store.hooks, [resolve(input.workspace)]: record },
	}
	writeStore(path, next)
	return record
}

/** Drop `workspace`'s record. Answers whether there was one. */
export function forgetHookTrust(input: { workspace: string; trustPath?: string }): boolean {
	const path = input.trustPath ?? hooksTrustPath()
	const { store } = readTrustStore(path)
	const key = resolve(input.workspace)
	if (store.hooks[key] === undefined) return false
	const hooks: Record<string, HookTrustRecord> = { ...store.hooks }
	delete hooks[key]
	writeStore(path, { schemaVersion: TRUST_FILE_SCHEMA_VERSION, hooks })
	return true
}

function writeStore(path: string, store: HookTrustStore): void {
	mkdirSync(dirname(path), { recursive: true })
	const temporary = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`
	writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8')
	try {
		renameSync(temporary, path)
	} catch (error) {
		// A leftover temp file would be read by nobody, but leaving one behind on
		// every failed write is litter; the rename error still reaches the caller.
		try {
			unlinkSync(temporary)
		} catch {
			// Already gone.
		}
		throw error
	}
	lastGood.set(path, store)
}

function asStore(raw: unknown): HookTrustStore | undefined {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
	const document = raw as Record<string, unknown>
	if (document['schemaVersion'] !== TRUST_FILE_SCHEMA_VERSION) return undefined
	const hooks = document['hooks']
	if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) return undefined
	const records: Record<string, HookTrustRecord> = {}
	for (const [key, value] of Object.entries(hooks as Record<string, unknown>)) {
		if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
		const record = value as Record<string, unknown>
		if (typeof record['digest'] !== 'string' || typeof record['at'] !== 'number') return undefined
		records[key] = { digest: record['digest'], at: record['at'] }
	}
	return { schemaVersion: TRUST_FILE_SCHEMA_VERSION, hooks: records }
}

function emptyStore(): HookTrustStore {
	return { schemaVersion: TRUST_FILE_SCHEMA_VERSION, hooks: {} }
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
