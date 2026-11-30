/**
 * Test scaffolding for hooks: throwaway directories, a hook script written at
 * runtime, and the two things every spec needs — a config from a file and a
 * service that keeps the lines it printed.
 *
 * Nothing here is committed as a child program: `writeScript` emits one `.mjs`
 * file into a temp directory and the config points at it with `"type": "argv"`
 * and `process.execPath`, so no test depends on a shell, on `sh` being on PATH,
 * or on how a particular platform quotes a command line.
 *
 * Every config load takes an explicit `env` and an explicit `trustPath`: a spec
 * must never read the developer's own `~/.config/z1/hooks.json`, and a trust
 * record written by one test must never satisfy another.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Json, ToolSchema } from '@z1/node'
import type { ToolService } from '@z1/runtime'

import {
	createHooksService,
	loadHooksConfig,
	type HookRunEntry,
	type HooksConfig,
	type HooksService,
} from '../src/index.ts'

/** A fresh directory no other test and no real `hooks.json` can be confused with. */
export async function temporaryDirectory(label: string): Promise<string> {
	return await mkdtemp(join(tmpdir(), `z1-hooks-${label}-`))
}

export async function removeDirectory(path: string): Promise<void> {
	// Windows keeps a directory handle for a moment after the last child that had
	// it as its `cwd` exits, so a single `rm` can fail with EBUSY.
	await rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

/** A directory a synchronous spec can create and forget. */
export function temporaryDirectorySync(label: string): string {
	return mkdtempSync(join(tmpdir(), `z1-hooks-${label}-`))
}

export function removeDirectorySync(path: string): void {
	rmSync(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

/** Write one hook program and return its absolute path. */
export function writeScript(directory: string, name: string, body: string): string {
	const path = join(directory, name)
	writeFileSync(path, body, 'utf8')
	return path
}

/**
 * A hook that runs `script` with no shell.
 *
 * `argv` rather than a shell line on purpose: these specs are about what a hook
 * *does*, and a quoting difference between `cmd.exe` and `sh` would be a second
 * thing under test.
 */
export function argvHook(
	script: string,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return { type: 'argv', command: process.execPath, args: [script], ...extra }
}

/** One file of a hooks config as a spec writes it. */
export function hooksDocument(hooks: Record<string, unknown>): Record<string, unknown> {
	return { schemaVersion: 1, hooks }
}

export interface LoadOptions {
	readonly workspace: string
	readonly file: string
	readonly trustPath?: string
	readonly env?: Record<string, string | undefined>
}

/**
 * Load a config from one file, with the user file and the trust store pinned
 * inside the workspace so nothing real leaks in.
 */
export function loadFile(options: LoadOptions): HooksConfig {
	return loadHooksConfig({
		workspace: options.workspace,
		env: {
			XDG_CONFIG_HOME: join(options.workspace, 'xdg'),
			Z1_TRUST_FILE: options.trustPath ?? join(options.workspace, 'trust.json'),
			...options.env,
		},
		file: options.file,
	})
}

export interface ServiceFixture {
	readonly service: HooksService
	readonly config: HooksConfig
	/** Every line the service printed, in order. */
	readonly lines: string[]
	/** Every hook run it recorded, in order. */
	readonly runs: HookRunEntry[]
	dispose(): Promise<void>
}

/** A service over `config`, keeping its log lines and its run records. */
export function serviceFor(
	config: HooksConfig,
	options: { readonly workspace: string; readonly env?: Record<string, string | undefined> },
): ServiceFixture {
	const lines: string[] = []
	const runs: HookRunEntry[] = []
	const service = createHooksService({
		config,
		workspace: options.workspace,
		env: options.env ?? {},
		log: (line) => lines.push(line),
		onRun: (entry) => runs.push(entry),
	})
	return {
		service,
		config,
		lines,
		runs,
		dispose: async () => await service.dispose(),
	}
}

export interface ToolFixture {
	readonly service: ToolService
	readonly calls: { name: string; args: Json }[]
	/** How many times `list()` was asked. */
	lists(): number
}

/**
 * A tool service that records its calls.
 *
 * `handlers` answer by name; a name with no handler echoes its arguments, so a
 * spec only writes the tool it is about. `list()` never changes, which is what
 * makes the byte-identical inventory assertion meaningful.
 */
export function toolFixture(
	handlers: Record<string, (args: Json) => Promise<Json> | Json> = {},
	names: readonly string[] = [],
): ToolFixture {
	const calls: { name: string; args: Json }[] = []
	let lists = 0
	const advertised = [...new Set([...names, ...Object.keys(handlers)])]
	return {
		calls,
		lists: () => lists,
		service: {
			async list(): Promise<readonly ToolSchema[]> {
				lists += 1
				return advertised.map((name) => ({ name, parameters: { type: 'object' } }))
			},
			async call(name: string, args: Json): Promise<Json> {
				calls.push({ name, args })
				const handler = handlers[name]
				return handler === undefined ? `ok ${name}` : await handler(args)
			},
		},
	}
}

/** True when `pid` is still a live process (signal 0 probe, EPERM counts as alive). */
export function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return (error as NodeJS.ErrnoException | null)?.code === 'EPERM'
	}
}

/**
 * Wait for a killed child to actually be gone.
 *
 * A killed process is not a dead process: on Windows `TerminateProcess` returns
 * before the pid stops answering, so a spec that asserts "no process survives"
 * has to poll rather than ask once.
 */
export async function waitForDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (!processAlive(pid)) return true
		await new Promise<void>((resolve) => setTimeout(resolve, 25))
	}
	return !processAlive(pid)
}

/**
 * The lines that are not the slow-hook status line.
 *
 * A hook that takes longer than {@link HOOK_SLOW_MS} also prints `· hook
 * PreToolUse[1] · 0.3s` (§C.3), and how long a child takes on a loaded machine
 * is not what any of these specs are about: assertions about *what the hook
 * layer said* filter that line out rather than pretend a machine is idle.
 */
export function hookLines(lines: readonly string[]): string[] {
	return lines.filter((line) => !line.startsWith('· hook '))
}

/** True on a platform whose process groups can be signalled. */
export const HAS_PROCESS_GROUPS = process.platform !== 'win32'
