/**
 * One hook, one child process.
 *
 * A hook is a child, never an in-process callback: it gets a deadline, a
 * process group of its own, SIGTERM → 1 s → SIGKILL, a shared stdout+stderr byte
 * budget and one write to stdin, all of which `runProcess` already implements
 * for `shell` and for MCP servers. Hooks therefore add no second kill sequence
 * and no second cap — this module only decides *what the outcome means*.
 *
 * The child's environment is `baseProcessEnv` (PATH, HOME, LANG, temp dirs,
 * `LC_*`, `*_PROXY`) plus the Windows names a child cannot start without, plus
 * the fixed `Z1_*` names of §B.8. Nothing else from the host reaches it, so a
 * hook cannot read `RIVER_API_KEY`, `OPENAI_API_KEY`, `GITHUB_TOKEN` or any
 * `Z1_*` it was not given.
 *
 * A slow hook is **not** degraded: past {@link HOOK_SLOW_MS} the console gets one
 * status line and the verdict still counts, exactly as a fast hook's would. Only
 * the deadline is a decision, which is why the process is the unit of decision
 * and a partial verdict is never read.
 *
 * @module @z1/hooks/runner
 */

import {
	PROCESS_KILL_GRACE_MS,
	WINDOWS_CHILD_ENV,
	baseProcessEnv,
	runProcess,
	type ProcessRunResult,
} from '@z1/node-host'

import type { HookEvent, HookKind, HookSpec } from './config.ts'
import { HOOK_MAX_REASON_CHARS, clipWithMarker } from './payload.ts'
import { parseHookStdout, tailOf } from './stdout.ts'

/** How long a hook may run before the console says so, once (§C.1). */
export const HOOK_SLOW_MS = 300

/** The grace a killed hook group gets between SIGTERM and SIGKILL, reused not redefined. */
export const HOOK_KILL_GRACE_MS = PROCESS_KILL_GRACE_MS

/**
 * What one hook run came to.
 *
 * `failure` covers a non-zero exit, a parse failure and a spawn failure;
 * `timed_out` and `output_limit` are separate because they are the two a person
 * can fix from the line alone. `skipped` is a hook a deny or the turn's budget
 * kept from running — never a failure, so `onError` has no say over it.
 */
export type HookOutcome =
	| 'consulted'
	| 'deny'
	| 'block'
	| 'failure'
	| 'timed_out'
	| 'output_limit'
	| 'cancelled'
	| 'skipped'

/** True when the outcome is a hook that broke rather than one that decided. */
export function isHookFailure(outcome: HookOutcome): boolean {
	return outcome === 'failure' || outcome === 'timed_out' || outcome === 'output_limit'
}

/** One hook run, as the console log and `onRun` see it. */
export interface HookRunEntry {
	readonly event: HookEvent
	readonly index: number
	readonly label: string
	/** The command as the file wrote it. Never model-visible (§B.4). */
	readonly command: string
	readonly kind: HookKind
	readonly outcome: HookOutcome
	readonly exitCode: number | null
	readonly signal: string | null
	readonly durationMs: number
	/** Why it blocked, failed or was skipped — the sentence a person reads. */
	readonly reason?: string
	/** Context the hook injected, already capped. */
	readonly additionalContext?: string
	/** Non-JSON stdout and stderr tail, for `z1 hooks test` and the turn log. */
	readonly diagnostics?: string
	readonly statusMessage?: string
}

export interface HookRunRequest {
	readonly spec: HookSpec
	/** The encoded payload: one line of JSON with its trailing newline. */
	readonly payload: string
	readonly cwd: string
	/** Already a bounded environment; see {@link hookProcessEnv}. */
	readonly env: Record<string, string>
	/** `hook:<event>:<runId>`, so an aborted run reaps exactly its own children. */
	readonly owner: string
	readonly signal?: AbortSignal
	/** Called once when a hook turns out to be slow, so the person sees it. */
	readonly onSlow?: (slow: { readonly spec: HookSpec; readonly durationMs: number }) => void
}

/** Run one hook to its outcome. Never throws: a hook failure is data. */
export async function runHook(request: HookRunRequest): Promise<HookRunEntry> {
	const { spec } = request
	const started = Date.now()
	const local = hookCommandLine(spec, request.env)
	let result: ProcessRunResult
	try {
		result = await runProcess(local.command, local.args, {
			cwd: request.cwd,
			env: request.env,
			timeoutMs: spec.timeoutMs,
			maxOutputBytes: spec.maxOutputBytes,
			stdin: request.payload,
			owner: request.owner,
			windowsVerbatimArguments: local.verbatim,
			...(request.signal === undefined ? {} : { signal: request.signal }),
		})
	} catch (error) {
		const durationMs = Date.now() - started
		return entry(spec, 'failure', durationMs, {
			reason: `could not start the hook: ${messageOf(error)}`,
		})
	}
	const durationMs = Date.now() - started

	// The status line is printed once, for the band where the hook was slow but
	// not hung. A timeout and a kill have their own line; a fast hook costs none.
	if (
		durationMs >= HOOK_SLOW_MS &&
		result.cancelled !== true &&
		!result.timedOut &&
		!result.outputLimit
	) {
		request.onSlow?.({ spec, durationMs })
	}

	return classify(spec, result, durationMs)
}

/** Map a finished child onto the exit-code contract (§B.6). */
function classify(spec: HookSpec, result: ProcessRunResult, durationMs: number): HookRunEntry {
	const stderr = result.stderr.trim()
	const detail = stderr === '' ? '' : `: ${clipWithMarker(stderr, HOOK_MAX_REASON_CHARS)}`

	// A cancelled hook is never a block and never a failure: the run is aborting.
	if (result.cancelled === true) {
		return entry(spec, 'cancelled', durationMs, { ...(detail === '' ? {} : { diagnostics: tailOf(result.stderr) }) })
	}
	if (result.timedOut) {
		return entry(spec, 'timed_out', durationMs, {
			reason: `timed out after ${String(spec.timeoutMs)} ms`,
		})
	}
	// A hook killed for its output is a failure *even with exit 0*: its stdout is
	// a prefix of a JSON object, and a prefix is not a decision.
	if (result.outputLimit) {
		return entry(spec, 'output_limit', durationMs, { reason: 'output limit reached' })
	}

	if (result.code === 0) {
		const parsed = parseHookStdout(spec.event, result.stdout)
		const diagnostics = joinDiagnostics(tailOf(result.stderr), parsed.diagnostics)
		if (parsed.kind === 'failure') {
			return entry(spec, 'failure', durationMs, {
				reason: parsed.failure,
				...(diagnostics === '' ? {} : { diagnostics }),
			})
		}
		if (parsed.kind === 'none') {
			return entry(spec, 'consulted', durationMs, {
				...(diagnostics === '' ? {} : { diagnostics }),
			})
		}
		const outcome: HookOutcome =
			parsed.decision === undefined ? 'consulted' : parsed.decision === 'block' ? 'block' : 'deny'
		return entry(spec, outcome, durationMs, {
			...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
			...(parsed.additionalContext === undefined
				? {}
				: { additionalContext: parsed.additionalContext }),
			...(diagnostics === '' ? {} : { diagnostics }),
		})
	}

	if (result.code === 2) {
		const reason = stderr === '' ? 'no reason given' : clipWithMarker(stderr, HOOK_MAX_REASON_CHARS)
		if (spec.event === 'PostToolUse' || spec.event === 'SessionStart') {
			// Deliberately not a block: nothing is left to block, and a turn left
			// in a state nobody designed is worse than a reported failure.
			return entry(spec, 'failure', durationMs, { reason: `exit 2${detail}` })
		}
		return entry(spec, spec.event === 'Stop' ? 'block' : 'deny', durationMs, { reason })
	}

	if (result.code === null) {
		return entry(spec, 'failure', durationMs, {
			reason: `signal ${result.signal ?? 'unknown'}${detail}`,
		})
	}
	return entry(spec, 'failure', durationMs, { reason: `exit ${String(result.code)}${detail}` })
}

function entry(
	spec: HookSpec,
	outcome: HookOutcome,
	durationMs: number,
	extra: {
		readonly reason?: string
		readonly additionalContext?: string
		readonly diagnostics?: string
		readonly exitCode?: number | null
		readonly signal?: string | null
	} = {},
): HookRunEntry {
	return {
		event: spec.event,
		index: spec.index,
		label: spec.label,
		command: spec.command,
		kind: spec.kind,
		outcome,
		exitCode: extra.exitCode ?? null,
		signal: extra.signal ?? null,
		durationMs,
		...(extra.reason === undefined ? {} : { reason: extra.reason }),
		...(extra.additionalContext === undefined
			? {}
			: { additionalContext: extra.additionalContext }),
		...(extra.diagnostics === undefined ? {} : { diagnostics: extra.diagnostics }),
		...(spec.statusMessage === undefined ? {} : { statusMessage: spec.statusMessage }),
	}
}

function joinDiagnostics(left: string, right: string | undefined): string {
	const parts = [left, right ?? ''].filter((part) => part !== '')
	return parts.join('\n')
}

/** The two ways a shell line becomes an argv, and the argv case as given. */
export function hookCommandLine(
	spec: HookSpec,
	env: Record<string, string>,
	platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; verbatim: boolean } {
	if (spec.kind === 'argv') {
		return { command: spec.command, args: [...spec.args], verbatim: false }
	}
	if (platform === 'win32') {
		// `%ComSpec% /d /s /c` is the documented way to run one command line on
		// Windows; `/d` disables AutoRun, `/s` makes the quoting rules predictable
		// (`/s` strips the one outer pair of quotes and leaves the rest alone — which
		// is why the line is wrapped here, once, and handed over verbatim: Node's own
		// escaping would turn an inner quote into `\\"`, and `cmd` reads that as a
		// literal backslash).
		const comspec = env['ComSpec'] ?? env['COMSPEC'] ?? 'cmd.exe'
		return {
			command: comspec,
			args: ['/d', '/s', '/c', `"${spec.command}"`],
			verbatim: true,
		}
	}
	return { command: 'sh', args: ['-c', spec.command], verbatim: false }
}

/**
 * The child's environment: the allowlist, the Windows names, then the `Z1_*`
 * overlay. The overlay is last because `Z1_HOOK_ACTIVE=1` must win over anything
 * inherited — that one variable is the recursion guard.
 */
export function hookProcessEnv(
	overlay: Record<string, string>,
	hostEnv: Record<string, string | undefined> = process.env,
	platform: NodeJS.Platform = process.platform,
): Record<string, string> {
	const overrides: Record<string, string> = {}
	if (platform === 'win32') {
		for (const name of WINDOWS_CHILD_ENV) {
			const value = lookupEnv(hostEnv, name)
			if (value !== undefined) overrides[name] = value
		}
	}
	return baseProcessEnv({ ...overrides, ...overlay })
}

/**
 * One host variable by name.
 *
 * Windows spells the same variable `SystemRoot`, `SYSTEMROOT` or `Path`
 * depending on who started the process, and a plain object copied out of
 * `process.env` is not case-insensitive the way `process.env` itself is. An
 * exact match always wins, so a POSIX host is unaffected.
 */
function lookupEnv(
	hostEnv: Record<string, string | undefined>,
	name: string,
): string | undefined {
	const exact = hostEnv[name]
	if (exact !== undefined) return exact
	const wanted = name.toLowerCase()
	for (const [key, value] of Object.entries(hostEnv)) {
		if (value !== undefined && key.toLowerCase() === wanted) return value
	}
	return undefined
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
