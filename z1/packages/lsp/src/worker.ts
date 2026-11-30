/**
 * The checker child: one process, one `ts.LanguageService` per project, and a
 * newline-delimited JSON request loop (§A.1, §D.1).
 *
 * This file is deliberately **self-contained**: its only imports are `node:`
 * core modules, and it imports nothing from `@z1/lsp`. The reason is the parent:
 * the host spawns this file from `src/worker.ts` under Node's type stripping in
 * a test, and from `lib/worker.js` in an installed build — a relative
 * `./types.js` import would resolve in one of those and not the other, and a
 * child that cannot start is a feature that silently does nothing.
 *
 * Three decisions are worth knowing before reading it:
 *
 * 1. **The compiler is handed over, never looked up.** This child loads the
 *    `typescript` its host names on the command line and nothing else. It used
 *    to resolve `typescript` from the workspace itself, which is the whole of the
 *    P0 this file was fixed for: `require` of `node_modules/typescript/lib/
 *    typescript.js` runs that file's top level, and a cloned repository decides
 *    what is there. Who may be trusted is the host's question — it is the process
 *    that has the person in front of it, the `Z1_TRUST_CONFIG=1` and the trust
 *    record (`@z1/lsp/trust`) — so the child does no walking of its own and a
 *    workspace cannot get code executed by writing a `node_modules`. The
 *    diagnostics a model reads are still produced by the project's own `tsc`
 *    version: the host resolved it from the edited file upward, never from z1's
 *    install (§A.1 reason 2). A missing argument is a fatal
 *    `{"fatal":"no-typescript"}` and exit `3`, like every other way this child
 *    can have no compiler; the host answers that before it spawns anything.
 * 2. **The child reads the file itself** (`readFileSync`, then the 1 MiB and NUL
 *    rules of §C.3). The host never sends file text: no megabyte frames, no
 *    host-side read of source bytes, and the compiler sees exactly what the edit
 *    committed.
 * 3. **Positions are 1-based on the wire.** TypeScript's `LineAndCharacter` is
 *    0-based for both, and this is the only place in the package that adds 1
 *    (§D.1 — the classic off-by-one, pinned by a test).
 *
 * The protocol, four messages, every one answerable in one round trip:
 *
 * ```
 * host → worker   {"id":1,"op":"check","file":"C:/ws/src/a.ts"}
 *                 {"id":2,"op":"status"}
 *                 {"id":3,"op":"dispose"}
 * worker → host   {"ready":true,"typescript":"6.0.3"}
 *                 {"id":1,"ok":true,"result":{…}}
 *                 {"id":1,"ok":false,"error":{"code":"checker-error","message":"…"}}
 *                 {"fatal":"no-typescript","message":"…"}   (then exit 3)
 * ```
 *
 * @module @z1/lsp/worker
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'

/** A source file over this size is not checked (§C.3). */
const MAX_FILE_BYTES = 1024 * 1024

/** How many projects keep a live `LanguageService` (§D.1). */
const MAX_PROJECTS = 4

/** Config file names, in the order they win a directory. */
const PROJECT_FILES: readonly string[] = ['tsconfig.json', 'jsconfig.json']

/** Extensions this engine will consider at all (§A.5). */
const CHECKED_EXTENSIONS: ReadonlySet<string> = new Set([
	'.ts',
	'.tsx',
	'.mts',
	'.cts',
	'.js',
	'.jsx',
	'.mjs',
	'.cjs',
])

/** One diagnostic as the host reads it: 1-based, code with its prefix. */
interface WireDiagnostic {
	readonly line: number
	readonly col: number
	readonly endLine: number
	readonly endCol: number
	readonly severity: string
	readonly code: string
	readonly message: string
}

/** What one `check` answers. */
interface CheckAnswer {
	readonly status: 'ok' | 'not-checked'
	readonly reason?: string
	readonly project?: string
	readonly typescript?: string
	readonly durationMs: number
	readonly diagnostics?: readonly WireDiagnostic[]
}

/** A `LanguageService`, as much of it as this file touches. */
interface Service {
	getSyntacticDiagnostics(file: string): readonly RawDiagnostic[]
	getSemanticDiagnostics(file: string): readonly RawDiagnostic[]
	dispose(): void
}

/** A TypeScript diagnostic, loosely typed because `ts` is loaded at run time. */
interface RawDiagnostic {
	readonly file?: { readonly fileName: string; getLineAndCharacterOfPosition(offset: number): { line: number; character: number } }
	readonly start?: number
	readonly length?: number
	readonly category: number
	readonly code: number
	readonly messageText: unknown
}

/** One project: its parsed config, its service, and the text it has seen. */
interface Project {
	readonly path: string
	readonly dir: string
	options: Record<string, unknown>
	fileNames: Set<string>
	projectReferences: unknown
	configMtimeMs: number
	service: Service | undefined
	/** Text last handed to the service, keyed by normalized path. */
	texts: Map<string, string>
	/** Version counter per normalized path; a new text is what bumps it. */
	versions: Map<string, number>
}

/** A failure this file reports rather than throws. */
class WorkerFailure extends Error {
	readonly code: string

	constructor(code: string, message: string) {
		super(message)
		this.code = code
	}
}

// --- argv ------------------------------------------------------------------

const argv = new Map<string, string>()
for (const raw of process.argv.slice(2)) {
	const equals = raw.indexOf('=')
	if (!raw.startsWith('--') || equals < 0) continue
	argv.set(raw.slice(2, equals), raw.slice(equals + 1))
}

const workspace = resolve(argv.get('workspace') ?? process.cwd())
const tsHint = argv.get('typescript')

/** Write one protocol line. A write that fails is a dead parent; the exit hook wins. */
function send(message: unknown): void {
	try {
		process.stdout.write(`${JSON.stringify(message)}\n`)
	} catch {
		// The host is gone. Nothing to report to.
	}
}

/** Say why nothing can be checked, then leave with the code the host knows. */
function fatal(reason: string, message: string): never {
	send({ fatal: reason, message })
	process.exitCode = 3
	process.exit(3)
	throw new Error(message)
}

// --- typescript ------------------------------------------------------------

const requireFromHere = createRequire(import.meta.url)

/**
 * A `--typescript` value may be the compiler's entry file, its package
 * directory, or a directory whose `node_modules` holds it — the three things a
 * host naturally has when it resolved one.
 *
 * A file is taken as given, whatever it is called: the host resolved it, vetted
 * it and named it, and a `typescript` whose entry is not `*.js` is still the
 * compiler this child was told to load.
 *
 * The `name` test, not merely "there is a package.json here", because a
 * workspace root also has one and requiring it would answer the workspace's own
 * main module instead of a compiler.
 */
function pickTypeScript(hint: string): string | undefined {
	const absolute = resolve(hint)
	if (isFile(absolute)) return absolute
	if (existsSync(join(absolute, 'lib', 'typescript.js'))) return absolute
	const packageJson = join(absolute, 'package.json')
	if (existsSync(packageJson)) {
		try {
			const name: unknown = (JSON.parse(readFileSync(packageJson, 'utf8')) as { name?: unknown }).name
			if (name === 'typescript') return absolute
		} catch {
			// A broken package.json is not a compiler; fall through to the walk.
		}
	}
	try {
		return requireFromHere.resolve('typescript', { paths: [absolute] })
	} catch {
		return undefined
	}
}

// The one place this child can execute somebody else's code, and it loads only
// the file its host named. `workspace` is data — it is the repository being
// edited, written by whoever wrote it — so no `node_modules/typescript` is ever
// resolved from it here: the walking, the trust decision and the consent all
// belong to the host (`engine.ts`, `trust.ts`), which is the process with the
// person in front of it.
if (tsHint === undefined || tsHint.trim() === '') {
	fatal(
		'no-typescript',
		'no --typescript: this checker loads only a compiler its host resolved and trusted, never one it finds in the workspace',
	)
}

const typescriptPath = pickTypeScript(tsHint)
if (typescriptPath === undefined) {
	fatal('no-typescript', `cannot resolve typescript from ${resolve(tsHint)}`)
}

let ts: any
try {
	ts = requireFromHere(typescriptPath)
} catch (error) {
	fatal('no-typescript', `cannot load typescript from ${typescriptPath}: ${(error as Error).message}`)
}

// --- helpers ---------------------------------------------------------------

/**
 * One spelling for a path, so two paths compare.
 *
 * TypeScript's `fileNames` are forward-slashed and `LanguageService` callbacks
 * arrive back-slashed on Windows, and the same file must not be two keys. Case
 * folding belongs to the platforms that fold it; POSIX keeps its case.
 */
function normalizePath(path: string): string {
	const slashed = path.replaceAll(sep, '/')
	return process.platform === 'linux' ? slashed : slashed.toLowerCase()
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile()
	} catch {
		return false
	}
}

function extensionOf(path: string): string {
	const at = path.lastIndexOf('.')
	return at < 0 ? '' : path.slice(at).toLowerCase()
}

/**
 * The file's bytes, or the reason there are none.
 *
 * The binary rule is `z1-tools`' own: a NUL byte or U+FFFD means the compiler
 * would only produce noise about a file nobody meant to type (§C.3).
 */
function readSource(path: string): string {
	let size: number
	try {
		size = statSync(path).size
	} catch (error) {
		throw new WorkerFailure('unreadable', `cannot read the file (${errnoOf(error)})`)
	}
	if (size > MAX_FILE_BYTES) {
		throw new WorkerFailure('unreadable', `the file is ${String(size)} bytes, over the ${String(MAX_FILE_BYTES)}-byte cap`)
	}
	const buffer = readFileSync(path)
	const text = buffer.toString('utf8')
	if (buffer.includes(0) || text.includes('\uFFFD')) {
		throw new WorkerFailure('unreadable', 'the file is not a UTF-8 text file (NUL or U+FFFD in the file)')
	}
	return text
}

function errnoOf(error: unknown): string {
	const code = (error as { code?: unknown }).code
	return typeof code === 'string' ? code : 'EUNKNOWN'
}

/** The nearest `tsconfig.json`, then `jsconfig.json`, from `start` up to the workspace. */
function findProject(start: string): string | undefined {
	let directory = start
	const stop = normalizePath(workspace)
	for (;;) {
		for (const name of PROJECT_FILES) {
			const candidate = join(directory, name)
			if (isFile(candidate)) return candidate
		}
		if (normalizePath(directory) === stop) return undefined
		const parent = dirname(directory)
		if (parent === directory) return undefined
		directory = parent
	}
}

// --- projects --------------------------------------------------------------

const projects = new Map<string, Project>()
/** Least recently used first. */
const lru: string[] = []
let parses = 0
let checks = 0

function touch(key: string): void {
	const at = lru.indexOf(key)
	if (at >= 0) lru.splice(at, 1)
	lru.push(key)
	while (lru.length > MAX_PROJECTS) {
		const oldest = lru.shift()
		if (oldest === undefined) break
		const record = projects.get(oldest)
		record?.service?.dispose()
		projects.delete(oldest)
	}
}

/**
 * Parse one project and register it.
 *
 * A config this cannot read is a `checker-error` rather than an empty program:
 * answering "no problems" for a project nobody could parse is the one answer
 * this feature must never give (§D.4).
 */
function projectFor(path: string): Project {
	const key = normalizePath(path)
	const existing = projects.get(key)
	if (existing !== undefined) {
		touch(key)
		return existing
	}
	const record = parseProject(path)
	projects.set(key, record)
	touch(key)
	return record
}

function parseProject(path: string): Project {
	parses += 1
	const dir = dirname(path)
	const configMtimeMs = mtimeOf(path)
	const read = ts.readConfigFile(path, ts.sys.readFile)
	if (read.error !== undefined) {
		throw new WorkerFailure('checker-error', ts.flattenDiagnosticMessageText(read.error.messageText, ' '))
	}
	const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dir, undefined, path)
	const errors = Array.isArray(parsed.errors) ? parsed.errors : []
	const fatalError = errors.find((entry: RawDiagnostic & { category: number }) => entry.category === ts.DiagnosticCategory.Error)
	if (fatalError !== undefined) {
		throw new WorkerFailure('checker-error', ts.flattenDiagnosticMessageText(fatalError.messageText, ' '))
	}
	const project: Project = {
		path,
		dir,
		// `noEmit` because a language service never writes; leaving it off makes
		// `tsc`-only options answer diagnostics about output that nobody creates.
		options: { ...parsed.options, noEmit: true },
		fileNames: new Set<string>((parsed.fileNames as readonly string[]).map(normalizePath)),
		projectReferences: parsed.projectReferences,
		configMtimeMs,
		service: undefined,
		texts: new Map<string, string>(),
		versions: new Map<string, number>(),
	}
	project.service = createService(project)
	return project
}

function mtimeOf(path: string): number {
	try {
		return statSync(path).mtimeMs
	} catch {
		return 0
	}
}

/** One `LanguageService` over a project, reading the disk through `ts.sys`. */
function createService(project: Project): Service {
	const host: Record<string, unknown> = {
		getScriptFileNames: () => [...project.fileNames],
		getScriptVersion: (fileName: string) => String(project.versions.get(normalizePath(fileName)) ?? 0),
		getScriptSnapshot: (fileName: string) => {
			const key = normalizePath(fileName)
			let text = project.texts.get(key)
			if (text === undefined) {
				const read = ts.sys.readFile(fileName) as string | undefined
				if (read === undefined) return undefined
				text = read
				project.texts.set(key, text)
			}
			return ts.ScriptSnapshot.fromString(text)
		},
		getCurrentDirectory: () => project.dir,
		getCompilationSettings: () => project.options,
		getDefaultLibFileName: (options: unknown) => ts.getDefaultLibFilePath(options),
		// The workspace's compiler owns every file operation, so line endings,
		// case folding and symlinks behave exactly as they do for `tsc`.
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile,
		readDirectory: ts.sys.readDirectory,
		directoryExists: ts.sys.directoryExists,
		getDirectories: ts.sys.getDirectories,
		getNewLine: () => '\n',
		// A monorepo's referenced project is judged from its source, which is what
		// the project has on disk; building it is `tsc -b`'s job, not a check's.
		useSourceOfProjectReferenceRedirect: () => true,
	}
	return ts.createLanguageService(host, ts.createDocumentRegistry()) as Service
}

/**
 * Hand the service the file's current text, and bump its version when it moved.
 *
 * This is the whole cache invalidation story (§D.2): the `LanguageService` is the
 * cache, and the only thing that invalidates it is text it has not seen. A
 * version that did not change means the service answers from its own program,
 * which is what makes a second check 245 ms and a syntactic pass 7 ms.
 */
function refresh(project: Project, file: string): void {
	const key = normalizePath(file)
	const text = readFileSync(file, 'utf8')
	if (project.texts.get(key) === text) return
	project.texts.set(key, text)
	project.versions.set(key, (project.versions.get(key) ?? 0) + 1)
}

/** Re-parse a config a new file, or a changed `tsconfig.json`, made stale. */
function reparse(project: Project): void {
	parses += 1
	const read = ts.readConfigFile(project.path, ts.sys.readFile)
	if (read.error !== undefined) {
		throw new WorkerFailure('checker-error', ts.flattenDiagnosticMessageText(read.error.messageText, ' '))
	}
	const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, project.dir, undefined, project.path)
	project.options = { ...parsed.options, noEmit: true }
	project.fileNames = new Set<string>((parsed.fileNames as readonly string[]).map(normalizePath))
	project.projectReferences = parsed.projectReferences
	project.configMtimeMs = mtimeOf(project.path)
}

function severityOf(category: number): string {
	if (category === ts.DiagnosticCategory.Error) return 'error'
	if (category === ts.DiagnosticCategory.Warning) return 'warning'
	if (category === ts.DiagnosticCategory.Suggestion) return 'suggestion'
	return 'info'
}

/** One TypeScript diagnostic as the wire's flat, 1-based shape. */
function wireDiagnostic(diagnostic: RawDiagnostic, checked: string): WireDiagnostic | undefined {
	const file = diagnostic.file
	if (file !== undefined && normalizePath(file.fileName) !== checked) return undefined
	let line = 1
	let col = 1
	let endLine = 1
	let endCol = 1
	if (file !== undefined && typeof diagnostic.start === 'number') {
		const start = file.getLineAndCharacterOfPosition(diagnostic.start)
		const end = file.getLineAndCharacterOfPosition(diagnostic.start + (diagnostic.length ?? 0))
		line = start.line + 1
		col = start.character + 1
		endLine = end.line + 1
		endCol = end.character + 1
	}
	return {
		line,
		col,
		endLine,
		endCol,
		severity: severityOf(diagnostic.category),
		code: typeof diagnostic.code === 'number' && diagnostic.code !== 0 ? `TS${String(diagnostic.code)}` : '',
		message: String(ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')),
	}
}

// --- the two verbs ---------------------------------------------------------

function check(file: string): CheckAnswer {
	const started = Date.now()
	checks += 1
	const absolute = resolve(file)
	if (!CHECKED_EXTENSIONS.has(extensionOf(absolute))) {
		return { status: 'not-checked', reason: 'extension', durationMs: Date.now() - started }
	}
	readSource(absolute)
	const projectPath = findProject(dirname(absolute))
	if (projectPath === undefined) {
		return { status: 'not-checked', reason: 'no-project', durationMs: Date.now() - started }
	}
	const project = projectFor(projectPath)
	const key = normalizePath(absolute)
	if (!project.fileNames.has(key)) {
		// `fileNames` is a snapshot of the directory at parse time. A file the
		// project's own `include` now covers is worth one re-parse (§D.1).
		reparse(project)
		if (!project.fileNames.has(key)) {
			return {
				status: 'not-checked',
				reason: 'not-in-project',
				project: project.path,
				durationMs: Date.now() - started,
			}
		}
	} else if (mtimeOf(project.path) !== project.configMtimeMs) {
		reparse(project)
	}
	refresh(project, absolute)
	const service = project.service
	if (service === undefined) throw new WorkerFailure('checker-error', 'the project has no language service')
	const raw = [...service.getSyntacticDiagnostics(absolute), ...service.getSemanticDiagnostics(absolute)]
	const diagnostics: WireDiagnostic[] = []
	for (const diagnostic of raw) {
		const mapped = wireDiagnostic(diagnostic, key)
		if (mapped !== undefined) diagnostics.push(mapped)
	}
	return {
		status: 'ok',
		project: project.path,
		typescript: String(ts.version),
		durationMs: Date.now() - started,
		diagnostics,
	}
}

function status(): Record<string, unknown> {
	return {
		projects: [...projects.values()].map((project) => ({
			path: project.path,
			files: project.fileNames.size,
		})),
		parses,
		checks,
		typescript: String(ts.version),
	}
}

// --- request loop ----------------------------------------------------------

function handle(line: string): void {
	let message: unknown
	try {
		message = JSON.parse(line)
	} catch {
		return
	}
	if (typeof message !== 'object' || message === null) return
	const request = message as { id?: unknown; op?: unknown; file?: unknown }
	const id = request.id
	const op = request.op
	if (typeof op !== 'string') return
	if (op === 'dispose') {
		send({ id, ok: true, result: { disposed: true } })
		// A graceful exit: the host asked, so it is waiting for this process to go.
		setTimeout(() => {
			process.exit(0)
		}, 10)
		return
	}
	try {
		if (op === 'status') {
			send({ id, ok: true, result: status() })
			return
		}
		if (op === 'check' && typeof request.file === 'string') {
			send({ id, ok: true, result: check(request.file) })
			return
		}
		throw new WorkerFailure('bad-request', `unknown op "${op}"`)
	} catch (error) {
		const failure = error instanceof WorkerFailure ? error : new WorkerFailure('checker-error', (error as Error).message)
		send({ id, ok: false, error: { code: failure.code, message: failure.message } })
	}
}

send({ ready: true, typescript: String(ts.version) })

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', (line) => {
	if (line.trim() === '') return
	handle(line)
})
lines.on('close', () => {
	// The parent closed stdin: that is the documented way to ask a child to go.
	process.exit(0)
})
