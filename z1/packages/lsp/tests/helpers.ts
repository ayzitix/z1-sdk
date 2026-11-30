/**
 * Shared harness: a real temp workspace, the repository's own compiler, and a
 * fake tool service that writes bytes and answers the module's exact strings.
 *
 * Nothing below the fake is mocked. The engine, the transport, the child and the
 * decorator are the shipped code, because the point of these tests is what a
 * model actually reads — a stubbed engine would prove the renderer and nothing
 * else.
 *
 * `z1-tools` is a JavaScript module in a different repository, so its result
 * strings are reproduced here from its own source (`lib/fs.js` `writeTool` /
 * `editTool`, `lib/patch.js` `applyPatch`) rather than imported. That is the same
 * constraint the brief records in §B.6: the two repositories meet in a live check,
 * not in a test import.
 *
 * @module tests/helpers
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import type { Json } from '@z1/node'
import type { ToolService } from '@z1/runtime'

import type { LspLog } from '../src/types.js'

const requireHere = createRequire(import.meta.url)

/**
 * The `typescript` package this repository builds with.
 *
 * Every fixture passes it as the engine's `typescript` option: a temp workspace
 * has no `node_modules`, and creating one would be a symlink, a copy or a network
 * install — none of which a test should need (§G).
 */
export function typeScriptDir(): string {
	return resolve(dirname(requireHere.resolve('typescript')), '..')
}

/** A `tsconfig.json` that checks `src` with the settings a fixture needs. */
export const TSCONFIG = `${JSON.stringify(
	{
		compilerOptions: {
			strict: true,
			noEmit: true,
			target: 'es2022',
			module: 'esnext',
			moduleResolution: 'bundler',
			skipLibCheck: true,
		},
		include: ['src'],
	},
	null,
	2,
)}\n`

/**
 * The environment every fixture engine gets.
 *
 * The deadline is raised well above §D.3's 6 000 ms default because these specs
 * run beside each other and beside every other package's, and a first check that
 * loses a CPU race must not take the timeout path: `failure.spec.ts` owns that
 * path deliberately, with a stub and its own 1 000 ms.
 */
export const FIXTURE_ENV: Record<string, string> = { Z1_LSP_TIMEOUT_MS: '30000' }

/** Create a temp workspace and write `files` into it. The caller removes it. */
export async function makeWorkspace(files: Record<string, string> = {}): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'z1-lsp-'))
	await writeFiles(root, files)
	return root
}

/** Write more files into an existing workspace. */
export async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
	for (const [path, content] of Object.entries(files)) {
		await writeFileAt(root, path, content)
	}
}

/** Write one file, creating its directory. */
export async function writeFileAt(root: string, path: string, content: string): Promise<void> {
	const absolute = join(root, path)
	await mkdir(dirname(absolute), { recursive: true })
	await writeFile(absolute, content, 'utf8')
}

export async function removeWorkspace(root: string): Promise<void> {
	await rm(root, { recursive: true, force: true })
}

/**
 * Is this pid still a process?
 *
 * `process.kill(pid, 0)` sends no signal and asks the kernel whether the pid
 * exists, which is the only portable way a test can assert that a child was
 * really killed rather than merely forgotten (§D.3, tests 17 and 20).
 */
export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

/** What `serviceLog` received, in order. */
export interface LogLines {
	readonly log: LspLog
	readonly lines: { readonly level: string; readonly message: string }[]
}export function collectLog(): LogLines {
	const lines: { level: string; message: string }[] = []
	return {
		log: (level, message) => {
			lines.push({ level, message })
		},
		lines,
	}
}

/** What one fake call did, for a test that wants to see the dispatch. */
export interface FakeTools extends ToolService {
	readonly calls: { readonly name: string; readonly args: Json }[]
}

/**
 * `z1-tools`' three mutating calls, writing the same bytes and answering the same
 * strings.
 *
 * The arguments are the module's own (`path`, `oldText`/`newText`,
 * `content`), except `apply_patch`, which takes the files a patch would apply
 * instead of the patch text: this fake exists to reproduce the *result* format,
 * and the patch grammar is `z1-tools`' business, not this package's.
 */
export function fakeTools(root: string): FakeTools {
	const calls: { name: string; args: Json }[] = []
	return {
		calls,
		list: async () => [],
		call: async (name: string, args: Json): Promise<Json> => {
			calls.push({ name, args })
			const record =
				typeof args === 'object' && args !== null && !Array.isArray(args)
					? (args as Record<string, Json>)
					: {}

			if (name === 'edit') {
				const path = String(record['path'] ?? '')
				const oldText = String(record['oldText'] ?? record['old_string'] ?? '')
				const newText = String(record['newText'] ?? record['new_string'] ?? '')
				const absolute = join(root, path)
				const current = await readFile(absolute, 'utf8')
				if (!current.includes(oldText)) {
					throw new Error(`edit: "oldText" was not found in ${path}`)
				}
				if (oldText === newText) return `no change: ${path} (the replacement text is identical)`
				await writeFile(absolute, current.replace(oldText, newText), 'utf8')
				return `edited ${path} (1 replacement)`
			}

			if (name === 'write') {
				const path = String(record['path'] ?? '')
				const content = String(record['content'] ?? '')
				const absolute = join(root, path)
				await mkdir(dirname(absolute), { recursive: true })
				await writeFile(absolute, content, 'utf8')
				return `wrote ${path} (${String(Buffer.byteLength(content, 'utf8'))} bytes)`
			}

			if (name === 'apply_patch') {
				const files = Array.isArray(record['files'])
					? (record['files'] as { path: string; content: string }[])
					: []
				const untouched = Array.isArray(record['noChange']) ? (record['noChange'] as string[]) : []
				const lines: string[] = []
				for (const file of files) {
					await mkdir(dirname(join(root, file.path)), { recursive: true })
					await writeFile(join(root, file.path), file.content, 'utf8')
					lines.push(`${file.path} (changed)`)
				}
				for (const path of untouched) lines.push(`${path} (no change)`)
				const header = `patched ${String(files.length)} blocks in ${String(files.length)} files`
				return [header, ...lines].join('\n')
			}

			throw new Error(`tool "${name}" is not part of this fake`)
		},
	}
}

/** `z1.tool.call`'s contract: a throw means `isError: true`, a value means text. */
export async function callAsTool(
	tools: ToolService,
	name: string,
	args: Json,
): Promise<{ readonly text: string; readonly isError: boolean }> {
	try {
		const result = await tools.call(name, args)
		return { text: typeof result === 'string' ? result : JSON.stringify(result), isError: false }
	} catch (error) {
		return { text: error instanceof Error ? error.message : String(error), isError: true }
	}
}
