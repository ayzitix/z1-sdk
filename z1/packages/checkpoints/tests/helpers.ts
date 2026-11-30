/**
 * Test harness: a real `mkdtemp` workspace, a real store, and a fake tool
 * service that declares what it is about to change.
 *
 * No mock filesystem and no fake store: the point of these tests is the bytes
 * on disk and the files the store leaves there, so everything below the fake
 * tool is the shipped code. The fake tool is deliberate too — a checkpoint must
 * work for *any* tool that declares its mutations, so the tests drive the
 * decorator directly instead of pulling `z1-tools` (a JavaScript module with a
 * worker context) into a TypeScript package.
 *
 * The signing key is a path outside the workspace, which is what a real run does
 * (`~/.z1/checkpoint.key`): a key inside the workspace would be both
 * checkpoint-able and a second place a clone could attack.
 *
 * @module tests/helpers
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { Json } from '@z1/node'
import type { ToolMutation, ToolService } from '@z1/runtime'

import {
	createCheckpointStore,
	withCheckpoints,
	type CheckpointScope,
	type CheckpointStore,
	type RetentionLimits,
} from '../src/index.js'

const created: string[] = []

/** Every temp directory this file made; `cleanup` removes them. */
export function track(directory: string): string {
	created.push(directory)
	return directory
}

export async function cleanup(): Promise<void> {
	for (const directory of created.splice(0)) {
		await rm(directory, { recursive: true, force: true }).catch(() => {})
	}
}

/** A tool the decorator sees: it declares paths, then changes them. */
export interface FakeTool {
	name: string
	mutations(args: Json): readonly ToolMutation[]
	run(args: Json): Promise<Json>
}

/** The `ToolService` a module would expose, without the worker. */
export function fakeService(tools: readonly FakeTool[]): ToolService {
	return {
		async call(name: string, args: Json): Promise<Json> {
			const tool = tools.find((candidate) => candidate.name === name)
			if (tool === undefined) throw new Error(`unknown tool "${name}"`)
			return await tool.run(args)
		},
		async list() {
			return []
		},
		async mutations(name: string, args: Json) {
			const tool = tools.find((candidate) => candidate.name === name)
			if (tool === undefined) throw new Error(`unknown tool "${name}"`)
			return tool.mutations(args)
		},
	}
}

export interface Env {
	root: string
	workspace: string
	keyPath: string
	store: CheckpointStore
	logs: string[]
	/** A store on the same workspace with another session or another key. */
	storeFor(options: { session?: string; keyPath?: string; retention?: Partial<RetentionLimits> }): CheckpointStore
	/** A tool service that checkpoints through `env.store`. */
	tools(tools: readonly FakeTool[], scope?: Partial<CheckpointScope>): ToolService
	path(relative: string): string
	write(relative: string, data: string | Uint8Array): Promise<void>
	read(relative: string): Promise<Buffer>
	text(relative: string): Promise<string>
	exists(relative: string): Promise<boolean>
	/** Names of every file under the workspace, POSIX and relative. */
	walk(relative?: string): Promise<string[]>
}

export async function createEnv(
	options: { session?: string; retention?: Partial<RetentionLimits>; workspaceName?: string } = {},
): Promise<Env> {
	const root = track(await mkdtemp(join(tmpdir(), 'z1-checkpoints-')))
	const workspace = join(root, options.workspaceName ?? 'ws')
	await mkdir(workspace, { recursive: true })
	const keyPath = join(root, 'checkpoint.key')
	const logs: string[] = []
	const session = options.session ?? 'session-a'

	const make = (overrides: { session?: string; keyPath?: string; retention?: Partial<RetentionLimits> } = {}): CheckpointStore => {
		const retention = overrides.retention ?? options.retention
		return createCheckpointStore({
			workspace,
			session: overrides.session ?? session,
			env: { Z1_CHECKPOINT_KEY: overrides.keyPath ?? keyPath },
			...(retention === undefined ? {} : { retention }),
			log: (level, message) => {
				logs.push(`${level}: ${message}`)
			},
		})
	}

	const store = make()

	const env: Env = {
		root,
		workspace,
		keyPath,
		store,
		logs,
		storeFor: make,
		tools(fakes: readonly FakeTool[], scope: Partial<CheckpointScope> = {}): ToolService {
			return withCheckpoints(fakeService(fakes), {
				store,
				scope: () => ({ session, runId: 'run-1', owner: 'main', turn: 0, ...scope }),
			})
		},
		path: (relative: string) => join(workspace, relative),
		async write(relative: string, data: string | Uint8Array): Promise<void> {
			const target = join(workspace, relative)
			await mkdir(dirname(target), { recursive: true })
			await writeFile(target, data)
		},
		read: (relative: string) => readFile(join(workspace, relative)),
		text: (relative: string) => readFile(join(workspace, relative), 'utf8'),
		async exists(relative: string): Promise<boolean> {
			try {
				await stat(join(workspace, relative))
				return true
			} catch {
				return false
			}
		},
		async walk(relative = '.'): Promise<string[]> {
			const { readdir } = await import('node:fs/promises')
			const found: string[] = []
			const visit = async (directory: string): Promise<void> => {
				let entries
				try {
					entries = await readdir(join(workspace, directory), { withFileTypes: true })
				} catch {
					return
				}
				for (const entry of entries) {
					const next = directory === '.' ? entry.name : `${directory}/${entry.name}`
					if (entry.isDirectory()) await visit(next)
					else found.push(next)
				}
			}
			await visit(relative)
			return found
		},
	}
	return env
}

/** sha256 of bytes — the only digest any assertion here trusts. */
export function sha256(data: Uint8Array | string): string {
	return createHash('sha256').update(data).digest('hex')
}

/** Every file under a directory, absolute. */
export async function filesUnder(directory: string): Promise<string[]> {
	const { readdir } = await import('node:fs/promises')
	const found: string[] = []
	const visit = async (current: string): Promise<void> => {
		let entries
		try {
			entries = await readdir(current, { withFileTypes: true })
		} catch {
			return
		}
		for (const entry of entries) {
			const next = join(current, entry.name)
			if (entry.isDirectory()) await visit(next)
			else found.push(next)
		}
	}
	await visit(directory)
	return found
}

/** The manifest a checkpoint wrote, parsed. */
export async function manifestOf(store: CheckpointStore, session: string, n: number): Promise<Record<string, unknown>> {
	const text = await readFile(join(store.root, session, String(n), 'manifest.json'), 'utf8')
	return JSON.parse(text) as Record<string, unknown>
}
