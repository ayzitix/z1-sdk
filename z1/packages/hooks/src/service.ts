/**
 * The decorator, the budget and the five events.
 *
 * `PreToolUse` runs **before** `inner` and before any approval prompt, so a
 * deny costs the person no prompt and cannot resurrect a name the run does not
 * advertise: the tool gate wraps this service, so a name outside
 * `RunOptions.tools` is rejected before a hook is reached (`ref:`
 * `runtime/src/tool-gate.ts`). `PostToolUse` runs after the result exists and
 * only appends context — the tool already happened, and a `PostToolUse` exit 2
 * is therefore a failure rather than a block.
 *
 * The merge is deny-wins and there is nothing else to merge: a hook contributes
 * a monotone deny layer, `list()` passes through untouched, and there is no
 * code path that turns a hook's output into "permitted" (§D.2, §D.3).
 *
 * Two rules make a hook unlike a tool call. Hooks belong to **this** process,
 * not to a module worker — a hook must run even when the tool ran in one — and
 * every hook run is tagged `hook:<event>:<runId>`, so an aborted run reaps
 * exactly its own children. And hook runs are **not** `RunEvent`s (§C.5): the
 * journal schema, `graphDigest` and `resume` are untouched, and a resumed run
 * replays its cached `z1.tool.call` without re-firing its hooks. The `onRun`
 * sink is where the console records them instead.
 *
 * The per-turn budget exists because 1 hook × 40 tool calls × 10 s is a hung
 * turn with extra steps. Whichever of the 100 runs and the 60 s of wall clock
 * runs out first stops *new* hooks for that turn; it never fails a call, and it
 * says so once.
 *
 * @module @z1/hooks/service
 */

import type { Json } from '@z1/node'
import type { ToolService } from '@z1/runtime'

import {
	HOOK_BLOCKING_EVENTS,
	HOOK_EVENTS,
	type HookEvent,
	type HookSpec,
	type HooksConfig,
} from './config.ts'
import { hookMatcherMatches } from './matcher.ts'
import {
	encodeHookPayload,
	hookBasePayload,
	hookFilePath,
	postToolPayload,
	preToolPayload,
	sessionStartPayload,
	stopPayload,
	userPromptPayload,
	type HookPayload,
	type HookPayloadContext,
	type SessionStartSource,
} from './payload.ts'
import {
	hookProcessEnv,
	isHookFailure,
	runHook,
	type HookRunEntry,
} from './runner.ts'
import { formatHookContext, type HookContextEntry } from './stdout.ts'

/** How many hook runs one turn may spend, and how much wall clock (§C.1). */
export const HOOK_MAX_RUNS_PER_TURN = 100
export const HOOK_MAX_WAIT_MS_PER_TURN = 60_000

/** The facts a payload carries that the runtime cannot know by itself. */
export type HookContext = HookPayloadContext

/**
 * Fill in what a caller did not say.
 *
 * `role`, `mode` and `turn` default rather than being guessed from the graph: a
 * run whose caller says nothing is a `coder` in `auto` with no session, which is
 * what a bare `z1 run` is, and a hook can tell `turn: 0` from a real turn.
 */
export function hookContext(patch: Partial<HookContext> = {}): HookContext {
	return {
		runId: patch.runId ?? '',
		sessionId: patch.sessionId ?? '',
		cwd: patch.cwd ?? '',
		role: patch.role ?? 'coder',
		mode: patch.mode ?? 'auto',
		turn: patch.turn ?? 0,
	}
}

/** The per-turn budget: 100 runs and 60 s of hook wall clock. */
export class HookBudget {
	readonly maxRuns: number
	readonly maxWaitMs: number
	runs = 0
	waitMs = 0

	constructor(options: { readonly maxRuns?: number; readonly maxWaitMs?: number } = {}) {
		this.maxRuns = options.maxRuns ?? HOOK_MAX_RUNS_PER_TURN
		this.maxWaitMs = options.maxWaitMs ?? HOOK_MAX_WAIT_MS_PER_TURN
	}

	/** True when no new hook may start. */
	get spent(): boolean {
		return this.runs >= this.maxRuns || this.waitMs >= this.maxWaitMs
	}

	/** Which half of the budget ran out, in the words the console line uses. */
	get reason(): string {
		return this.runs >= this.maxRuns
			? `${String(this.maxRuns)} runs`
			: `${String(this.maxWaitMs / 1_000)} s`
	}

	startRun(): void {
		this.runs += 1
	}

	addWait(durationMs: number): void {
		this.waitMs += durationMs
	}

	beginTurn(): void {
		this.runs = 0
		this.waitMs = 0
	}
}

/** What each session-scoped event carries (§B.3). */
export interface SessionHookInputs {
	readonly SessionStart: {
		readonly source: SessionStartSource
		readonly model?: string
		readonly tools: readonly string[]
	}
	readonly UserPromptSubmit: { readonly prompt: string }
	readonly Stop: {
		readonly stopHookActive: boolean
		readonly toolCallCount: number
		readonly lastAssistantMessage: string
	}
}

/** The three events that need a session, a person's prompt or an answer. */
export type SessionHookEvent = keyof SessionHookInputs

/** One event's outcome, in the terms a caller acts on. */
export interface HookEventResult {
	readonly event: HookEvent
	readonly runs: readonly HookRunEntry[]
	/** `UserPromptSubmit`: no run starts. `Stop`: one continuation. */
	readonly blocked: boolean
	readonly label?: string
	readonly reason?: string
	/** Context blocks, labelled and capped, ready for the `system` slot. */
	readonly context: string
}

export interface HookToolInput {
	/** The tools the run already has; every name goes here untouched. */
	readonly inner: ToolService
	readonly context?: Partial<HookContext>
	/**
	 * What cancels **this run**. A hook child otherwise waits out its deadline
	 * (10 s by default, 300 s at most) while the person has already pressed
	 * Ctrl-C, so the run's own signal is handed to the child: on abort the group
	 * is SIGTERMed, SIGKILLed after the grace, and the hook settles `cancelled`
	 * rather than `timed_out` (§C.4). Omitted, only `dispose()` ends a hook.
	 */
	readonly signal?: AbortSignal
}

export interface HooksServiceInput {
	readonly config: HooksConfig
	readonly workspace: string
	readonly env?: Record<string, string | undefined>
	/** One console line per failure, slow hook, ignored block or spent budget. */
	readonly log?: (line: string) => void
	/** Where every hook run is recorded, since they are not `RunEvent`s (§C.5). */
	readonly onRun?: (entry: HookRunEntry) => void
	/** Shared across runs when one turn is more than one run. */
	readonly budget?: HookBudget
}

export interface HooksService {
	readonly config: HooksConfig
	/** False when nothing may fire: no hooks, `Z1_HOOKS=0`, or an inherited `Z1_HOOK_ACTIVE`. */
	readonly enabled: boolean
	/** How many hooks would run. */
	readonly count: number
	readonly budget: HookBudget
	fire<E extends SessionHookEvent>(
		event: E,
		input: SessionHookInputs[E],
		context?: Partial<HookContext>,
	): Promise<HookEventResult>
	toolService(input: HookToolInput): ToolService
	/** A new turn: the budget and the once-per-turn log lines start again. */
	beginTurn(): void
	dispose(): Promise<void>
}

/** One hook run's outcome inside the decorator, before it becomes an event result. */
interface SequenceResult {
	readonly runs: readonly HookRunEntry[]
	readonly blocked: boolean
	readonly label?: string
	readonly reason?: string
	readonly context: string
}

export function createHooksService(input: HooksServiceInput): HooksService {
	const config = input.config
	const workspace = input.workspace
	const log = input.log ?? ((line: string): void => void process.stderr.write(`${line}\n`))
	const budget = input.budget ?? new HookBudget()
	const enabled = config.disabled === undefined && config.count > 0
	const controller = new AbortController()
	const pending = new Set<Promise<void>>()
	const announced = new Set<string>()

	/** One line per turn per hook: a broken guard must not fill the screen (§D.5). */
	function logOnce(key: string, line: string): void {
		if (announced.has(key)) return
		announced.add(key)
		log(line)
	}

	function announceBudget(): void {
		logOnce(
			'budget',
			`hooks · budget for this turn is spent (${budget.reason}); no more hooks until the next turn`,
		)
	}

	function specsFor(event: HookEvent): readonly HookSpec[] {
		const specs = config.hooks.get(event) ?? []
		return specs.filter((spec) => spec.enabled)
	}

	/**
	 * The hooks of one event whose matcher selects this tool name.
	 *
	 * The matcher is applied per call rather than per run because a group is
	 * `write|edit|patch`: the same configured hooks answer differently for a
	 * `read`, and a `PreToolUse` guard for writers must not run on a reader.
	 */
	function matching(specs: readonly HookSpec[], toolName: string): readonly HookSpec[] {
		return specs.filter((spec) => hookMatcherMatches(spec.matcher, toolName))
	}

	function skipped(spec: HookSpec, reason: string): HookRunEntry {
		return {
			event: spec.event,
			index: spec.index,
			label: spec.label,
			command: spec.command,
			kind: spec.kind,
			outcome: 'skipped',
			exitCode: null,
			signal: null,
			durationMs: 0,
			reason,
			...(spec.statusMessage === undefined ? {} : { statusMessage: spec.statusMessage }),
		}
	}

	/** The fixed `Z1_*` names of §B.8, on top of the child allowlist. */
	function envFor(
		spec: HookSpec,
		context: HookContext,
		tool: { readonly name: string; readonly callId: string; readonly file?: string } | undefined,
	): Record<string, string> {
		return hookProcessEnv({
			Z1_HOOK_EVENT: spec.event,
			Z1_HOOK_INDEX: String(spec.index),
			// The recursion guard: a hook that runs `z1` must not have that process
			// fire hooks of its own, or one config becomes a fork bomb (§B.8).
			Z1_HOOK_ACTIVE: '1',
			Z1_RUN_ID: context.runId,
			Z1_SESSION_ID: context.sessionId,
			Z1_WORKSPACE: context.cwd === '' ? workspace : context.cwd,
			...(tool === undefined ? {} : { Z1_TOOL_NAME: tool.name, Z1_TOOL_CALL_ID: tool.callId }),
			...(tool?.file === undefined ? {} : { Z1_HOOK_FILE: tool.file }),
		})
	}

	/** Run one hook and record it, whether it decided, failed or was slow. */
	async function runOne(
		spec: HookSpec,
		context: HookContext,
		payload: HookPayload,
		env: Record<string, string>,
		signal: AbortSignal,
	): Promise<HookRunEntry> {
		budget.startRun()
		const entry = await runHook({
			spec,
			payload: encodeHookPayload(payload),
			cwd: context.cwd === '' ? workspace : context.cwd,
			env,
			owner: `hook:${spec.event}:${context.runId}`,
			signal,
			onSlow: (slow): void => {
				const seconds = `${(slow.durationMs / 1_000).toFixed(1)}s`
				log(
					slow.spec.statusMessage === undefined
						? `· hook ${slow.spec.label} · ${seconds}`
						: `· hook ${slow.spec.label} · ${slow.spec.statusMessage} · ${seconds}`,
				)
			},
		})
		budget.addWait(entry.durationMs)
		input.onRun?.(entry)
		if (isHookFailure(entry.outcome)) {
			logOnce(
				`failed:${entry.label}`,
				`hooks · ${entry.label} failed · ${entry.reason ?? entry.outcome}`,
			)
		}
		return entry
	}

	/**
	 * Run hooks in file order until one blocks, the budget runs out, or the list
	 * ends. A hook after a block is `skipped`, not a failure: it was never asked.
	 *
	 * `options.signal` is the run's own cancel when the caller has one, so a hook
	 * child dies with the interrupt instead of holding it for its deadline. The
	 * events that have no run behind them (a session's `Stop`) pass nothing and
	 * fall back to this service's `dispose()` signal.
	 */
	async function runSequence(
		specs: readonly HookSpec[],
		context: HookContext,
		tool: { readonly name: string; readonly callId: string; readonly file?: string } | undefined,
		payloadOf: (spec: HookSpec) => HookPayload,
		options: { readonly blocking: boolean; readonly ignoreBlock?: boolean; readonly signal?: AbortSignal },
	): Promise<SequenceResult> {
		const runs: HookRunEntry[] = []
		const contexts: HookContextEntry[] = []
		const signal = options.signal ?? controller.signal
		let blocker: HookRunEntry | undefined

		for (const spec of specs) {
			if (blocker !== undefined) {
				runs.push(skipped(spec, `blocked by [${String(blocker.index)}]`))
				continue
			}
			if (budget.spent) {
				announceBudget()
				runs.push(skipped(spec, 'budget for this turn is spent'))
				continue
			}
			const env = envFor(spec, context, tool)
			const payload = payloadOf(spec)

			if (spec.async) {
				// Nothing waits for this hook: its stdout, stderr and exit code are
				// ignored entirely, and `dispose()` kills it with the turn.
				budget.startRun()
				log(`· hook ${spec.label} · async · started`)
				const task = runHook({
					spec,
					payload: encodeHookPayload(payload),
					cwd: context.cwd === '' ? workspace : context.cwd,
					env,
					owner: `hook:${spec.event}:${context.runId}`,
					signal,
				})
					.then((entry) => {
						budget.addWait(entry.durationMs)
						input.onRun?.(entry)
					})
					.catch(() => undefined)
				pending.add(task)
				void task.finally(() => pending.delete(task))
				runs.push({
					...skipped(spec, 'async'),
					outcome: 'consulted',
					diagnostics: 'started asynchronously; output and exit code are ignored',
				})
				continue
			}

			const entry = await runOne(spec, context, payload, env, signal)
			runs.push(entry)
			if (entry.additionalContext !== undefined) {
				contexts.push({ label: entry.label, text: entry.additionalContext })
			}
			// `onError` is read for the two blocking events only (§A.3): a broken
			// guard becomes the same block, with the failure as its reason. A
			// cancelled hook never blocks — the run is aborting.
			const failedClosed =
				options.blocking &&
				spec.onError === 'deny' &&
				isHookFailure(entry.outcome) &&
				HOOK_BLOCKING_EVENTS.includes(spec.event)
			const decided = entry.outcome === 'deny' || entry.outcome === 'block' || failedClosed
			if (!decided || !options.blocking) continue
			if (entry.outcome === 'block' && options.ignoreBlock === true) {
				// One continuation at most (§I.4). Enforced here rather than in a
				// caller, because two callers would mean two chances to loop.
				logOnce(
					`ignored:${entry.label}`,
					`hooks · ${entry.label} · ignored · one continuation at most`,
				)
				continue
			}
			blocker = entry
		}

		return {
			runs,
			blocked: blocker !== undefined,
			...(blocker === undefined ? {} : { label: blocker.label }),
			...(blocker?.reason === undefined ? {} : { reason: blocker.reason }),
			context: formatHookContext(contexts),
		}
	}

	const service: HooksService = {
		config,
		enabled,
		count: config.count,
		budget,

		async fire<E extends SessionHookEvent>(
			event: E,
			fireInput: SessionHookInputs[E],
			patch: Partial<HookContext> = {},
		): Promise<HookEventResult> {
			const context = hookContext({ cwd: workspace, ...patch })
			const specs = specsFor(event)
			if (!enabled || specs.length === 0) {
				return { event, runs: [], blocked: false, context: '' }
			}
			const base = hookBasePayload(event, context)
			const sequence = await runSequence(
				specs,
				context,
				undefined,
				() => sessionPayload(event, base, fireInput),
				{
					// `UserPromptSubmit` refuses the prompt, `Stop` asks for one
					// continuation, `SessionStart` blocks nothing at all (§B.6).
					blocking: event === 'UserPromptSubmit' || event === 'Stop',
					ignoreBlock:
						event === 'Stop' && (fireInput as SessionHookInputs['Stop']).stopHookActive,
				},
			)
			return {
				event,
				runs: sequence.runs,
				blocked: sequence.blocked,
				...(sequence.label === undefined ? {} : { label: sequence.label }),
				...(sequence.reason === undefined ? {} : { reason: sequence.reason }),
				context: sequence.context,
			}
		},

		toolService(toolInput: HookToolInput): ToolService {
			const context = hookContext({ cwd: workspace, ...toolInput.context })
			const pre = specsFor('PreToolUse')
			const post = specsFor('PostToolUse')
			// Nothing configured for a tool call means the very same instance, so a
			// run without hooks renders, lists and dispatches exactly as today.
			if (!enabled || (pre.length === 0 && post.length === 0)) return toolInput.inner

			// One signal for every hook this run's calls start: the run's own
			// cancel (Ctrl-C) composed with the one `dispose()` aborts, so a hook
			// dies with either and neither has to be a second mechanism.
			const signal =
				toolInput.signal === undefined
					? controller.signal
					: AbortSignal.any([controller.signal, toolInput.signal])

			let calls = 0

			/** The `PostToolUse` half, shared by a result and a throw. */
			const afterCall = async (
				name: string,
				args: Json,
				toolCallId: string,
				result: Json,
				isError: boolean,
				durationMs: number,
			): Promise<SequenceResult> => {
				const file = isError ? undefined : hookFilePath(name, args, workspace)
				return await runSequence(
					matching(post, name),
					context,
					{ name, callId: toolCallId, ...(file === undefined ? {} : { file }) },
					() =>
						postToolPayload(hookBasePayload('PostToolUse', context), {
							toolName: name,
							toolCallId,
							toolInput: args,
							response: result,
							isError,
							durationMs,
						}),
					{ blocking: false, signal },
				)
			}

			return {
				list: async () => await toolInput.inner.list(),
				// A hook decides about a call, never about which paths it will touch:
				// the declaration passes through so a layer above (checkpoints) still
				// sees the inner service's answer.
				...(toolInput.inner.mutations === undefined
					? {}
					: { mutations: async (name: string, args: Json) => await toolInput.inner.mutations?.(name, args) ?? [] }),

				call: async (name: string, args: Json): Promise<Json> => {
					const toolCallId = `${context.runId}/tool/${String((calls += 1))}`
					const before = await runSequence(
						matching(pre, name),
						context,
						{ name, callId: toolCallId },
						() =>
							preToolPayload(hookBasePayload('PreToolUse', context), {
								toolName: name,
								toolCallId,
								toolInput: args,
							}),
						{ blocking: true, signal },
					)
					if (before.blocked) {
						// The sentence the model reads, verbatim (§B.7): `z1.tool.call`
						// catches this throw and `z1.core.message` JSON-stringifies it.
						throw new Error(
							`tool "${name}" was blocked by a PreToolUse hook (${before.label ?? 'PreToolUse[1]'}): ${before.reason ?? 'no reason given'}`,
						)
					}

					const started = Date.now()
					let result: Json = null
					let isError = false
					let failure: unknown
					try {
						result = await toolInput.inner.call(name, args)
					} catch (error) {
						isError = true
						failure = error
						result = errorMessage(error)
					}
					// A patch that half-applied needs its formatter most, so a thrown
					// call still fires `PostToolUse` — with `isError` and the message.
					const after = await afterCall(
						name,
						args,
						toolCallId,
						result,
						isError,
						Date.now() - started,
					)
					if (isError) throw failure
					if (after.context === '') return result
					if (typeof result !== 'string') {
						logOnce(
							'non-string-result',
							'hooks · PostToolUse context not attached · a non-string tool result cannot carry it',
						)
						return result
					}
					return `${result}\n\n${after.context}`
				},
			}
		},

		beginTurn(): void {
			budget.beginTurn()
			announced.clear()
		},

		async dispose(): Promise<void> {
			controller.abort()
			await Promise.allSettled([...pending])
			pending.clear()
		},
	}

	return service
}

/** The payload of one session-scoped event, narrowed from its own input. */
function sessionPayload(
	event: SessionHookEvent,
	base: HookPayload,
	input: SessionHookInputs[SessionHookEvent],
): HookPayload {
	if (event === 'SessionStart') {
		const start = input as SessionHookInputs['SessionStart']
		return sessionStartPayload(base, start)
	}
	if (event === 'UserPromptSubmit') {
		return userPromptPayload(base, (input as SessionHookInputs['UserPromptSubmit']).prompt)
	}
	return stopPayload(base, input as SessionHookInputs['Stop'])
}

/**
 * The user message one `Stop` block becomes (§B.7).
 *
 * The sentence is this package's, not the console's, so the one continuation a
 * `Stop` hook may cause reads the same wherever a turn is run.
 */
export function hookBlockMessage(result: { readonly label?: string; readonly reason?: string }): string {
	const label = `--- hook: ${result.label ?? 'Stop[1]'} ---`
	return `${label}\n${result.reason ?? 'no reason given'}`
}

/** Every event, so a caller can print a row per event including the empty ones. */
export function hookEventsWithHooks(config: HooksConfig): readonly HookEvent[] {
	return HOOK_EVENTS.filter((event) =>
		(config.hooks.get(event) ?? []).some((spec) => spec.enabled),
	)
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
