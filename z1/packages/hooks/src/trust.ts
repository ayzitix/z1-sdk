/**
 * The trust record behind the workspace `hooks.json`.
 *
 * A workspace file can start commands, so it runs only when the person said so:
 * `Z1_TRUST_CONFIG=1`, or `z1 hooks trust` recorded a sha256 beside `tools.json`,
 * in `$XDG_CONFIG_HOME/z1/trust.json` (else `~/.config/z1/trust.json`, override
 * `Z1_TRUST_FILE`).
 *
 * The digest covers the two halves of "the code that will run": the file's
 * **canonical** JSON, `JSON.stringify` with object keys sorted recursively — that
 * is *semantic* identity, so reformatting keeps trust and adding a command loses
 * it — and the bytes of every file those commands name. The frame alone is not
 * the thing that executes: `bash .z1/hooks/guard-paths.sh` runs whatever
 * `guard-paths.sh` holds, so a `git pull` that rewrites the script (or the
 * `node_modules/.bin/prettier` a formatter hook invokes) would otherwise change
 * the code under a byte-identical frame. Each word of a shell line, and an argv
 * hook's command and arguments, is resolved against the workspace — the hook's
 * `cwd` — and a word that names an existing file inside it contributes that
 * file's digest. A word that names nothing contributes nothing, and the config
 * text is then the whole record.
 *
 * A named file is never skipped: one that cannot be read is recorded as
 * unreadable, and one that appears or disappears changes the record because its
 * entry does. Line endings are the one normalisation — CRLF folds to LF before
 * hashing, because `core.autocrlf` rewrites them on checkout and a fresh clone
 * must not lose trust — and nothing else about the bytes is folded.
 *
 * A `git pull` can rewrite `hooks.json` after a person trusted the directory, and
 * carrying trust across that change is the attack the digest exists to stop; that
 * is also why a changed file is a distinct state from an untrusted one — the
 * first means "someone edited this", the second means "you never agreed to this
 * directory". A record written before the named files were covered describes a
 * narrower trusted thing, so it answers `changed` and the person trusts once.
 *
 * The digest is computed where the record is read and written, once per session,
 * and never per dispatch: re-hashing a script before each run would move the
 * window rather than close it, and the decision the person made is about the code
 * the session starts with.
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
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

/** The only store version this host writes. */
export const TRUST_FILE_SCHEMA_VERSION = 1

/**
 * What a named file contributes when its bytes cannot be read.
 *
 * A marker, not an omission: a skipped entry would leave the digest unchanged
 * when a script stopped being readable, which is the one answer the check must
 * never give. A file that goes from unreadable to readable, or the other way,
 * changes the digest because this marker becomes a hash or a hash becomes this.
 */
const UNREADABLE_FILE_DIGEST = 'unreadable'

/**
 * One recorded workspace: {@link hookTrustDigest} of a config and the files it
 * names, and when it was recorded.
 */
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

/**
 * sha256 of {@link canonicalJson}, as 64 lowercase hex characters.
 *
 * The document alone is the *frame*: it says which files a person allowed to
 * run, not what is in them. {@link hookTrustDigest} is what a record stores.
 */
export function hookConfigDigest(document: unknown): string {
	return digestOf(document)
}

function digestOf(value: unknown): string {
	return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

/** One file a hook command names, with the digest of the bytes that will run. */
export interface HookTrustFile {
	/** Workspace-relative with `/` separators, so a checkout's absolute path is not in the digest. */
	readonly path: string
	/** sha256 of the file's bytes with CRLF folded to LF, or `unreadable`. */
	readonly digest: string
}

/**
 * The digest a record stores: the frame, and the files its commands name.
 *
 * This is the whole of the fix for "trusted the frame, ran someone else's
 * script": the digest of `hooks.json` alone is unchanged by a `git pull` that
 * rewrites `.z1/hooks/guard-paths.sh`, while the next tool call runs new code.
 */
export function hookTrustDigest(input: { document: unknown; workspace: string }): string {
	return digestOf({ config: input.document, files: hookNamedFiles(input) })
}

/**
 * The files a document's hook commands name, resolved against `workspace`.
 *
 * A shell line contributes its whitespace-separated words and an argv hook its
 * command and each argument, because those are what the child receives; a word
 * resolves here the way the child resolves it — against the workspace, which is
 * the hook's `cwd`. A word that names nothing there, or something outside it,
 * contributes nothing: `npx --no-install prettier` has no file to hash, and the
 * config text is then the whole record.
 *
 * Every hook counts, including one that `enabled: false` switches off. The flag
 * is part of the frame, so flipping it back on is already a change, and the file
 * it names must be the bytes a person accepted rather than whatever was there
 * while the hook was dark.
 *
 * The result is sorted and deduplicated, so the same set of files is the same
 * digest however many hooks name them and in what order — the frame already
 * carries the order, and nothing here may depend on it twice.
 */
export function hookNamedFiles(input: { document: unknown; workspace: string }): readonly HookTrustFile[] {
	const workspace = resolve(input.workspace)
	const files = new Map<string, string>()
	for (const word of hookCommandWords(input.document)) {
		const target = resolve(workspace, word)
		const path = insideWorkspace(workspace, target)
		if (path === undefined || files.has(path)) continue
		if (!existsSync(target)) continue
		files.set(path, fileDigest(target))
	}
	return [...files.entries()]
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		.map(([path, digest]) => ({ path, digest }))
}

/** `target` relative to `workspace` with `/` separators, or `undefined` when it is outside. */
function insideWorkspace(workspace: string, target: string): string | undefined {
	const path = relative(workspace, target)
	if (path === '' || isAbsolute(path)) return undefined
	if (path === '..' || path.startsWith(`..${sep}`)) return undefined
	return path.replaceAll('\\', '/')
}

/**
 * Every word the document's hook commands put on a command line, in file order.
 *
 * Read defensively, without the validation `config.ts` does: this runs on the
 * parsed document *before* it is known to be a config at all, and a document
 * whose shape is wrong must contribute no files rather than throw out of a trust
 * check.
 */
function hookCommandWords(document: unknown): readonly string[] {
	if (!isRecord(document)) return []
	const events = document['hooks']
	if (!isRecord(events)) return []
	const words: string[] = []
	for (const groups of Object.values(events)) {
		if (!Array.isArray(groups)) continue
		for (const group of groups) {
			if (!isRecord(group)) continue
			const hooks = group['hooks']
			if (!Array.isArray(hooks)) continue
			for (const hook of hooks) words.push(...commandWordsOf(hook))
		}
	}
	return words
}

function commandWordsOf(hook: unknown): readonly string[] {
	if (!isRecord(hook)) return []
	const command = hook['command']
	if (typeof command !== 'string') return []
	const args = hook['args']
	const passed = Array.isArray(args) ? args.filter((entry): entry is string => typeof entry === 'string') : []
	if (hook['type'] === 'argv') return [command, ...passed]
	return [...shellWords(command), ...passed]
}

/**
 * The words of a shell line.
 *
 * Whitespace and surrounding quotes are the whole parse: a hook line is a
 * command, not a grammar, and a word this splits wrongly resolves to no file —
 * so the worst case is the config text alone, never a file nobody runs. Quotes
 * are trimmed because `"$Z1_HOOK_FILE"` and `bash 'x.sh'` are shapes a person
 * writes; an expansion this cannot perform (`$Z1_HOOK_FILE`) names nothing.
 */
function shellWords(command: string): readonly string[] {
	return command
		.split(/\s+/)
		.map((word) => word.replace(/^['"]+|['"]+$/g, ''))
		.filter((word) => word !== '')
}

/**
 * The digest one named file contributes.
 *
 * Line endings are the only thing folded, because they are the only thing a
 * checkout rewrites on its own: with `core.autocrlf=true` the same commit lands
 * as CRLF on one machine and LF on another, and a raw-byte digest would make a
 * workspace a person trusted on their laptop untrusted on a fresh clone. Every
 * other byte counts.
 */
function fileDigest(path: string): string {
	let bytes: Buffer
	try {
		bytes = readFileSync(path)
	} catch {
		return UNREADABLE_FILE_DIGEST
	}
	return createHash('sha256').update(foldLineEndings(bytes)).digest('hex')
}

/**
 * `\r\n` → `\n`, byte by byte.
 *
 * `latin1` is a byte-preserving decode (one character per byte, and back), so
 * this cannot lose or invent a byte the way decoding a script as UTF-8 would
 * turn an invalid sequence into U+FFFD and two different files into one digest.
 */
function foldLineEndings(bytes: Buffer): Buffer {
	return Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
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
 * reformatted answers `trusted` and one added hook answers `changed` — and it
 * covers the files those hooks name, so a rewritten script answers `changed`
 * too.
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
	return record.digest === hookTrustDigest(input) ? 'trusted' : 'changed'
}

/**
 * Record `document` and the files its commands name as the trusted content of
 * `workspace`.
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
		digest: hookTrustDigest(input),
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
