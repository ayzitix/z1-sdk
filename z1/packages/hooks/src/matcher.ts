/**
 * Which tool names a matcher group selects.
 *
 * Absent or `"*"` means every tool; otherwise the value is a regular expression
 * tested against the tool name **anchored** (`^(?:…)$`). Anchoring is the one
 * deliberate difference from the reference implementation: `write` must select
 * `write` and not `overwrite`, because a guard that silently covers half the
 * names it looks like it covers is worse than no guard — and a repository with
 * a `overwrite` tool would otherwise be guarded by a rule written for `write`.
 *
 * An invalid expression is refused at load (`./config.ts`), so a typo cannot
 * silently disable a guard; {@link hookMatcherMatches} therefore only ever sees
 * a pattern that compiled once. Compiled expressions are cached per source
 * because a matcher is tested on every tool call of every run.
 *
 * @module @z1/hooks/matcher
 */

/** The one matcher every tool name satisfies. */
export const HOOK_MATCH_ALL = '*'

const compiled = new Map<string, RegExp>()

/**
 * Compile one matcher source into its anchored form.
 *
 * Throws the regular expression's own error (`Unterminated group`), so the
 * config line that reports it quotes what the author actually got wrong.
 */
export function compileHookMatcher(source: string): RegExp {
	const cached = compiled.get(source)
	if (cached !== undefined) return cached
	const expression = new RegExp(`^(?:${source})$`)
	compiled.set(source, expression)
	return expression
}

/** True when `toolName` is selected by `matcher`; absent and `*` select everything. */
export function hookMatcherMatches(matcher: string | undefined, toolName: string): boolean {
	if (matcher === undefined || matcher === HOOK_MATCH_ALL) return true
	return compileHookMatcher(matcher).test(toolName)
}

/** How a matcher reads in a list: `*` rather than an empty column. */
export function displayHookMatcher(matcher: string | undefined): string {
	return matcher === undefined || matcher === '' ? HOOK_MATCH_ALL : matcher
}
