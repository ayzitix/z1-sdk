import { DEFAULT_ROLE, DEFAULT_SECTIONS, ROLE_SECTIONS, type RoleId } from './defaults.ts'
import { skillsSection, type SkillLine } from './skills.ts'
import { stackSections } from './stack.ts'
import type { PromptSection, PromptVars, StackOptions, StackResult } from './types.ts'

/**
 * Bumped whenever the default text or the stack semantics change, so a stored
 * prompt hash can be tied to the version that produced it.
 *
 * 15: `core.editing`'s checkpoint bullet names no tool: it says a change made
 * with a file tool is checkpointed and a change made by running a command is
 * recorded but cannot be restored, so a read-only or planner run is no longer
 * told about five tools it cannot call. `core.loop`'s step 3 asks for the task
 * shape `plan.write` accepts — a `title` that ends in a check, the file or
 * command in `note`, the order in `dependsOn` — instead of a plan with a `risk`
 * field the tool has no room for, which a model that followed the sentence
 * literally got as a schema error.
 *
 * 14: `core.loop` gains one `whenExposed` bullet telling the model to read an
 * attached image with `image.read` instead of reasoning about its path or its
 * name. A run without that tool reads exactly what it read under 13.
 *
 * 13: `core.editing` gains a conditional bullet about the `diagnostics:` lines a
 * tool result may now end with, and `core.loop` gains one that sends a command
 * which does not exit to `background.start`. Both are `whenExposed`, like the
 * `plan.write` bullet, so a run that exposes neither tool reads exactly what it
 * read under 12.
 *
 * 12: `core.editing` gains one true sentence about checkpoints: every `write`,
 * `edit`, `apply_patch`, `mkdir` and `move` is checkpointed and the user undoes
 * the last one with `z1 rewind`, while `shell` effects are not. It says neither
 * that the model can rewind (it cannot) nor how many checkpoints are kept (a
 * number that a retention sweep would make false).
 *
 * 11: `core.plan` names a tool only in a bullet that is conditional on that tool
 * being exposed (`whenExposed`), so a planner run is not ordered to call
 * `task.update`; and `core.plan` and `core.loop`'s step 3 now quote one shared
 * `PLAN_TRIGGER` phrase instead of two different thresholds.
 *
 * 10: `core.skills` is a conditional section at priority 33: when a turn has
 * installed skills, the prompt lists their names and one clipped description
 * each, and points at the `skill.load` tool for the body. A run with no skills
 * renders the same prompt as 9, byte for byte.
 *
 * 9: `core.plan` is a section of its own at priority 45, and `core.loop`'s step
 * 3 points at `plan.write` when the run exposes it. The plan stopped being a
 * restatement in prose and became a document the agent owns, so the loop and
 * the plan now say the same thing in the same place.
 *
 * 8: `core.current_facts` and `core.loop` no longer command a tool the run may
 * not expose (`web.fetch`, `web.status`), the planner names a registered node
 * id instead of a "graph tool list" that does not exist, and the two read-only
 * roles say what to do if a write tool is in this turn's list.
 *
 * 7: the language rule became its own required `core.language` section, right
 * after the identity. It used to be the sixth bullet of `core.communication`,
 * where a small model ignored it in a long technical answer and replied in
 * English to a message in Russian.
 *
 * 6: `core.loop` requires every `subagent` launch to be announced in the same
 * step. A run suspended under 5 resumes into a different system prompt, which
 * is what the version exists to make visible.
 */
export const PROMPT_VERSION = '17'

export interface BuildPromptOptions {
  /** Role delta appended after the core. Defaults to `coder`. */
  role?: RoleId
  /** Extra sections, appended after the role delta. */
  sections?: readonly PromptSection[]
  /**
   * Installed skills this turn. Empty or absent renders no `core.skills`
   * section at all, so a run without skills produces exactly the prompt it
   * produced before this section existed.
   */
  skills?: readonly SkillLine[]
  vars?: PromptVars
  budgetTokens?: number
}

/**
 * Assembles the default prompt for one role. Extra sections are appended, not
 * merged: id collisions resolve through `stackSections`'s first-in-order rule.
 */
export function buildPrompt(options: BuildPromptOptions = {}): StackResult {
  const role = options.role ?? DEFAULT_ROLE
  const skills = skillsSection(options.skills ?? [])
  const sections = [
    ...DEFAULT_SECTIONS,
    ...(skills === undefined ? [] : [skills]),
    ROLE_SECTIONS[role],
    ...(options.sections ?? []),
  ]
  const budgetTokens = options.budgetTokens
  const stackOptions: StackOptions = budgetTokens === undefined ? {} : { budgetTokens }
  return stackSections(sections, options.vars ?? {}, stackOptions)
}

export { DEFAULT_BUDGET_TOKENS, sectionHash, stackSections, estimateTokens } from './stack.ts'
export {
  SKILLS_SECTION_CHAR_BUDGET,
  SKILLS_SECTION_ID,
  SKILL_DESCRIPTION_WIDTH,
  SKILL_DESCRIPTION_WIDTH_TIGHT,
  SKILL_NAME_STAGE_LIMIT,
  clipSkillDescription,
  skillsSection,
  skillsSectionText,
  type SkillLine,
} from './skills.ts'
export { DEFAULT_ROLE, DEFAULT_SECTIONS, ROLE_SECTIONS } from './defaults.ts'
export type { RoleId } from './defaults.ts'
export { renderTemplate } from './template.ts'
export type {
  PromptSection,
  PromptVars,
  RenderedSection,
  SectionSlot,
  StackOptions,
  StackResult,
} from './types.ts'
