/**
 * The one place the runtime decides whether a run's tools are checkpointed, and
 * what scope a checkpoint is filed under.
 *
 * It lives beside `runtime.ts` rather than inside it because that file is the
 * composition root of every feature at once: a dozen lines there are a merge
 * conflict with every other item in flight. Here the rule is one function and
 * one type, testable on its own.
 *
 * The switch follows `Z1_INSTALLED_TOOLS` / `Z1_TOOL_CREATOR`: on unless the
 * environment says otherwise, and a value that is neither is an error rather
 * than a silent default — a typo that silently enabled a feature nobody asked
 * for is the failure mode worth refusing.
 *
 * The scope comes from the facts a run already carries for hooks (`sessionId`,
 * `turn`) rather than a second per-run field: the console session is the same
 * session, and a checkpoint that disagreed with the transcript about which chat
 * it belongs to would be a bug nobody could see.
 *
 * @module @z1/bootstrap/checkpoints
 */

import {
	withCheckpoints,
	type CheckpointScope,
	type CheckpointStore,
	type CheckpointDecoratorOptions,
} from '@z1/checkpoints'
import type { ToolService } from '@z1/runtime'

/** `Z1_CHECKPOINTS=0` disables checkpointing for this process. */
export function checkpointsEnabled(env: Record<string, string | undefined>): boolean {
	const raw = env['Z1_CHECKPOINTS']
	if (raw === undefined || raw === '') return true
	const lowered = raw.toLowerCase()
	if (lowered === '1' || lowered === 'true') return true
	if (lowered === '0' || lowered === 'false') return false
	throw new Error(`Z1_CHECKPOINTS must be 1, 0, true or false, got "${raw}"`)
}

/** What a run knows about the turn it is in; every field is optional. */
export interface CheckpointRunFacts {
	/** The console session id, or `''` when the run has no session. */
	sessionId?: string
	/** The journal run id. */
	runId?: string
	/** 0-based ordinal of the user message that opened the turn. */
	turn?: number
	/** `main`, or `subagent:<runId>` for a delegated run. */
	owner?: string
}

/**
 * The scope a capture is filed under. A missing session becomes `local`, which
 * is the store's own fallback: a bare run in a workspace that never opened a
 * chat still gets an undo history rather than an error.
 */
export function checkpointScope(facts: CheckpointRunFacts): CheckpointScope {
	const session = facts.sessionId ?? ''
	return {
		session: session === '' ? 'local' : session,
		runId: facts.runId ?? '',
		owner: facts.owner ?? 'main',
		turn: facts.turn ?? 0,
	}
}

/**
 * Wrap a run's tool service so every mutating call is checkpointed.
 *
 * It sits directly **inside** the hooks decorator, which is the outermost link
 * of a run's tool chain, so a `PreToolUse` deny is decided before this one runs
 * and costs no capture. What still reaches it is every name the model can call —
 * the ones MCP servers, `env.keys`, the installed tools, `tool.create` and the
 * module composite answer included — each with its own mutations declared.
 */
export function withRunCheckpoints(
	inner: ToolService,
	options: { store: CheckpointStore; facts: CheckpointRunFacts } & Pick<CheckpointDecoratorOptions, 'log' | 'cacheSize'>,
): ToolService {
	return withCheckpoints(inner, {
		store: options.store,
		scope: () => checkpointScope(options.facts),
		...(options.log === undefined ? {} : { log: options.log }),
		...(options.cacheSize === undefined ? {} : { cacheSize: options.cacheSize }),
	})
}
