/**
 * The trust record behind the workspace's own compiler.
 *
 * Loading `node_modules/typescript` runs its top level. The checker loads the
 * compiler of the file being edited, which a cloned repository chooses, so the
 * most ordinary action in the product — writing one `.ts` file — would run the
 * repository's code with z1's privileges. That is the same hazard as the
 * workspace `hooks.json`, so it gets the same answer from the same store: a
 * compiler runs only when the person said so, with `Z1_TRUST_CONFIG=1` or with a
 * recorded sha256 that still matches (`@z1/hooks/trust`).
 *
 * **The store is `trust.json`, shared with `@z1/hooks`.** One file, one place a
 * person looks, and a record here is one more key in it: the absolute path of the
 * compiler's entry file. `@z1/hooks`' writer copies the keys it does not know, so
 * neither package can drop the other's records.
 *
 * **Keyed by the file, digested by its bytes.** The key is the file `require`
 * resolves to, and the digest is the sha256 of that file — a compiler has no
 * semantic identity the way a JSON document does, so anything else would be a
 * claim about text that is not the text that executes. Which file runs follows
 * from the package's own `main`/`exports`, so the digest covers a change to those
 * too, by covering what they point at. It does not cover a module the entry
 * `require`s: every version of `typescript` shipped today is one bundled file,
 * and digesting the tree on each check would be a `stat` walk per edit.
 *
 * **`untrusted` and `changed` are different sentences.** The first means nobody
 * ever approved this directory; the second means the bytes are not the ones that
 * were approved, which is what an `npm i typescript` bump produces. Both refuse,
 * because carrying trust across an upgrade is the attack the digest exists to
 * stop, and the person still has one word to say.
 *
 * **The one-shot also records.** `hooks.json` has `z1 hooks trust` to say yes
 * once and for all; a compiler has no such command yet, so `Z1_TRUST_CONFIG=1`
 * is both the yes for this process and the moment the digest is written down —
 * otherwise trusting the compiler of your own repository would mean exporting
 * the variable forever. The write is best effort: a record that cannot be stored
 * leaves this process just as trusted as the person asked for.
 *
 * The store is a *record*, not a capability: nothing here decides that a
 * compiler is safe, only whether these bytes are the ones a person accepted.
 *
 * @module @z1/lsp/trust
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'

/** The `trust.json` shape this host reads and writes, shared with `@z1/hooks`. */
export const TRUST_FILE_SCHEMA_VERSION = 1

/** The explicit yes: `Z1_TRUST_CONFIG=1`, or `true`, in any case. */
export const TRUST_ENV = 'Z1_TRUST_CONFIG'

/** What a compiler's digest means for this process. */
export type CompilerTrustState = 'trusted' | 'changed' | 'untrusted'

/** One recorded compiler: the digest of its entry file, and when it was recorded. */
interface CompilerTrustRecord {
	readonly digest: string
	readonly at: number
}

/**
 * The whole store, as much of it as this file reads.
 *
 * `hooks` holds `@z1/hooks`' workspace records and this package's compiler
 * records together; the value shape is identical, so one reader validates both.
 */
interface TrustStore {
	readonly hooks: Readonly<Record<string, CompilerTrustRecord>>
}

/** What one lookup answered, and the line to print when the store itself is broken. */
export interface CompilerTrustCheck {
	readonly state: CompilerTrustState
	/** One line, prefixed `lsp: `, when the file exists but could not be used. */
	readonly warning?: string
}

/** `$Z1_TRUST_FILE`, else `$XDG_CONFIG_HOME/z1/trust.json`, else `~/.config/z1/trust.json`. */
export function compilerTrustPath(env: Record<string, string | undefined> = process.env): string {
	const explicit = env['Z1_TRUST_FILE']?.trim()
	if (explicit !== undefined && explicit !== '') return resolve(explicit)
	const xdg = env['XDG_CONFIG_HOME']?.trim()
	const base = xdg === undefined || xdg === '' ? resolve(homedir(), '.config') : resolve(xdg)
	return resolve(base, 'z1', 'trust.json')
}

/** `Z1_TRUST_CONFIG=1` (or `true`, any case) is a person saying yes to this directory. */
export function envTrustsCompiler(env: Record<string, string | undefined>): boolean {
	const raw = env[TRUST_ENV]?.trim().toLowerCase()
	return raw === '1' || raw === 'true'
}

/**
 * sha256 of one file's bytes, as 64 lowercase hex characters.
 *
 * `undefined` when the file cannot be read: a digest of nothing would compare
 * equal to nothing, and a refusal is the only safe answer to "unreadable".
 */
export function compilerDigest(file: string): string | undefined {
	let bytes: Buffer
	try {
		bytes = readFileSync(file)
	} catch {
		return undefined
	}
	return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Whether the compiler at `compiler` may be loaded.
 *
 * The file is digested only when a record for it exists — an untrusted directory
 * answers after one `readFileSync` of a JSON file, not after hashing 9 MB of
 * somebody's `typescript.js` on every edit.
 */
export function checkCompilerTrust(input: {
	compiler: string
	trustPath?: string
}): CompilerTrustCheck {
	const path = input.trustPath ?? compilerTrustPath()
	const { store, warning } = readStore(path)
	const refused: CompilerTrustCheck =
		warning === undefined ? { state: 'untrusted' } : { state: 'untrusted', warning }
	const record = store.hooks[resolve(input.compiler)]
	if (record === undefined) return refused
	const digest = compilerDigest(input.compiler)
	if (digest === undefined) return refused
	return { state: digest === record.digest ? 'trusted' : 'changed' }
}

/**
 * Record `compiler`'s current bytes as trusted. Answers the digest, or `undefined`
 * when the file could not be read (nothing was written then).
 */
export function recordCompilerTrust(input: {
	compiler: string
	trustPath?: string
	now?: number
}): string | undefined {
	const digest = compilerDigest(input.compiler)
	if (digest === undefined) return undefined
	const path = input.trustPath ?? compilerTrustPath()
	const { store } = readStore(path)
	const hooks: Record<string, CompilerTrustRecord> = {
		...store.hooks,
		[resolve(input.compiler)]: { digest, at: input.now ?? Date.now() },
	}
	writeStore(path, { hooks })
	return digest
}

/** Read the store; a missing file is an empty store, a corrupt one is empty plus a line. */
function readStore(path: string): { store: TrustStore; warning?: string } {
	if (!existsSync(path)) return { store: emptyStore() }
	let text: string
	try {
		text = readFileSync(path, 'utf8')
	} catch (error) {
		return {
			store: emptyStore(),
			warning: `lsp: "${path}" could not be read (${messageOf(error)}); no workspace compiler is trusted`,
		}
	}
	let raw: unknown
	try {
		raw = JSON.parse(text) as unknown
	} catch (error) {
		return {
			store: emptyStore(),
			warning: `lsp: "${path}" is not valid JSON (${messageOf(error)}); no workspace compiler is trusted`,
		}
	}
	const store = asStore(raw)
	if (store === undefined) {
		return {
			store: emptyStore(),
			warning: `lsp: "${path}" is not a trust store; no workspace compiler is trusted`,
		}
	}
	return { store }
}

/**
 * Write the store the way `@z1/hooks` does: a temp file and a rename in the same
 * directory, so a reader sees the previous store or the new one and never a half
 * document the next read would call corrupt.
 */
function writeStore(path: string, store: TrustStore): void {
	mkdirSync(dirname(path), { recursive: true })
	const document = { schemaVersion: TRUST_FILE_SCHEMA_VERSION, hooks: store.hooks }
	const temporary = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`
	writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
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
}

function asStore(raw: unknown): TrustStore | undefined {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
	const document = raw as Record<string, unknown>
	if (document['schemaVersion'] !== TRUST_FILE_SCHEMA_VERSION) return undefined
	const hooks = document['hooks']
	if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) return undefined
	const records: Record<string, CompilerTrustRecord> = {}
	for (const [key, value] of Object.entries(hooks as Record<string, unknown>)) {
		if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
		const record = value as Record<string, unknown>
		if (typeof record['digest'] !== 'string' || typeof record['at'] !== 'number') return undefined
		records[key] = { digest: record['digest'], at: record['at'] }
	}
	return { hooks: records }
}

function emptyStore(): TrustStore {
	return { hooks: {} }
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
