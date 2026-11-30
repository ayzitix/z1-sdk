/**
 * The decorator: one checkpoint per mutating tool call, outermost in the run's
 * tool chain.
 *
 * Outermost because that is the only position that sees every name a model can
 * call — outside `tool.create`, MCP, `env.keys`, the installed tools and the
 * module composite — and because a decorator below it could mutate a file this
 * one never hears about (§A.2).
 *
 * The contract with the call is deliberately one-sided, and it is the whole
 * reason this is a decorator and not a hook: **a capture never fails the call**
 * (§A.8). `mutations()` throwing means "no checkpoint, one warning, the call
 * proceeds"; the store refusing means the same plus one appended note; the
 * capture exceeding its budget means a note. Only the tool's own failure
 * propagates, untouched.
 *
 * The note is *appended* to a string result rather than replacing it, because
 * the tool's answer is what the model is working from: the grammar is
 * `checkpoint <n>: <what> · <consequence>`, and it appears only when something
 * was not captured or the store refused. A JSON result is never edited — no
 * file-mutating tool in `z1-tools` returns one — so the note goes to the
 * console row and the manifest instead.
 *
 * @module @z1/checkpoints/decorator
 */

import type { Json } from '@z1/node'
import type { ToolMutation, ToolService } from '@z1/runtime'

import type { CheckpointLog, CheckpointStore } from './store.js'

/**
 * Who is calling. A callback, not a value: the console's session id exists only
 * after `ensureSession()`, so a decorator built before that must ask again on
 * every call.
 */
export interface CheckpointScope {
	session: string
	runId: string
	/** `main`, or `subagent:<runId>` — the two owners a checkpoint can have. */
	owner: string
	/** 0-based ordinal of the user message that opened the turn; correlation only. */
	turn: number
}

export interface CheckpointDecoratorOptions {
	store: CheckpointStore
	scope: () => CheckpointScope
	log?: CheckpointLog
	/** How many `name + args` verdicts to remember. `mutations` is pure, so this is exact. */
	cacheSize?: number
}

/** `mutations` is pure, so an identical argument list has an identical answer. */
function cacheKey(name: string, args: Json): string {
	let text: string
	try {
		text = JSON.stringify(args) ?? 'null'
	} catch {
		return `${name}\u0000?`
	}
	return `${name}\u0000${text}`
}

/**
 * Wrap `inner` so every mutating call is checkpointed.
 *
 * `mutations` is optional on `ToolService`, and so here: a service that cannot
 * say which paths it touches is passed through untouched rather than guessed
 * at. That is the difference between "not checkpointed" and "checkpointed
 * wrongly", and the brief prefers the first (§A.3).
 */
export function withCheckpoints(inner: ToolService, options: CheckpointDecoratorOptions): ToolService {
	const log: CheckpointLog = options.log ?? (() => {})
	const limit = options.cacheSize ?? 64
	const verdicts = new Map<string, readonly ToolMutation[]>()
	/** Names that could not declare their mutations, so the warning prints once. */
	const warned = new Set<string>()

	const resolve = async (name: string, args: Json): Promise<readonly ToolMutation[] | undefined> => {
		if (inner.mutations === undefined) return undefined
		const key = cacheKey(name, args)
		const cached = verdicts.get(key)
		if (cached !== undefined) return cached
		const answer = await inner.mutations(name, args)
		if (verdicts.size >= limit) verdicts.clear()
		verdicts.set(key, answer)
		return answer
	}

	const service: ToolService = {
		async call(name: string, args: Json): Promise<Json> {
			let declared: readonly ToolMutation[] | undefined
			try {
				declared = await resolve(name, args)
			} catch (error) {
				// A tool that cannot say what it touches is not a failing tool. The
				// verdict is remembered as "nothing declared" — `mutations` is pure,
				// so it would throw again — and the warning is printed once per name
				// rather than once per call (§A.8.1).
				verdicts.set(cacheKey(name, args), [])
				if (!warned.has(name)) {
					warned.add(name)
					log(
						'warn',
						`checkpoint: "${name}" did not declare its mutations (${error instanceof Error ? error.message : String(error)}); this call is not rewindable`,
					)
				}
				return await inner.call(name, args)
			}
			if (declared === undefined || declared.length === 0) return await inner.call(name, args)

			const scope = options.scope()
			const receipt = await options.store.capture({
				tool: name,
				mutations: declared,
				session: scope.session,
				runId: scope.runId,
				owner: scope.owner,
				turn: scope.turn,
			})

			let result: Json | undefined
			let failure: unknown
			let failed = false
			try {
				result = await inner.call(name, args)
			} catch (error) {
				failed = true
				failure = error
			} finally {
				// Committed after the call, even when it threw: the after-image is
				// what a later rewind compares against, and an entry left `open`
				// would make every later refusal unverifiable for no reason.
				if (receipt.n !== undefined) await options.store.finalize(receipt.n)
			}
			if (failed) throw failure
			return withNote(result ?? null, receipt.n, receipt.notes)
		},

		async list() {
			return await inner.list()
		},
	}

	if (inner.mutations !== undefined) {
		const delegate = inner.mutations.bind(inner)
		service.mutations = async (name: string, args: Json) => await delegate(name, args)
	}

	return service
}

/**
 * Append the capture's notes to a string result, one `checkpoint …` line each.
 * A non-string result is returned as it is: rewriting structured output would
 * break a tool that returns one, and no file-mutating tool does.
 */
function withNote(result: Json, n: number | undefined, notes: readonly string[]): Json {
	if (notes.length === 0 || typeof result !== 'string') return result
	const prefix = n === undefined ? 'checkpoint' : `checkpoint ${String(n)}`
	const lines = notes.map((entry) => `${prefix}: ${entry}`)
	return `${result}\n${lines.join('\n')}`
}
