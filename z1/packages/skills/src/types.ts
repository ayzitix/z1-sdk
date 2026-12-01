/**
 * The catalog's vocabulary. Kept in one file so `catalog.ts`, `policy.ts` and
 * `tool.ts` never disagree about what a skill, a scope or a warning is.
 */

/** Where a skill was found. */
export type SkillScope = 'user' | 'project' | 'workspace'

/**
 * `disabled` is the only storable state: an absent overlay entry means enabled,
 * so a skill installed after the overlay was written is on without a migration.
 */
export type SkillState = 'enabled' | 'disabled'

export interface SkillRecord {
  name: string
  /** Collapsed to one line and validated to 1–1024 characters. */
  description: string
  scope: SkillScope
  state: SkillState
  /** Absolute path of the `SKILL.md`. */
  path: string
  /** Absolute path of the directory holding it: the resources' root. */
  directory: string
  license: string | null
  allowedTools: string[]
  /** Tools the CLI reports as unavailable when adding the skill to context. */
  requiresTools?: string[]
  /** Every frontmatter key, in file order. Names the ones we ignore too. */
  keys: string[]
  /** `stat` size of `SKILL.md`. */
  bytes: number
  /** Files in the skill directory, recursive, `SKILL.md` excluded. */
  files: number
}

/**
 * The closed set of reasons a skill or a root does not appear. `duplicate_name`
 * is a warning, not a skip: the winner is listed and the losercode names both.
 */
export type SkillWarningCode =
  | 'no_frontmatter'
  | 'missing_name'
  | 'invalid_name'
  | 'missing_description'
  | 'description_too_long'
  | 'description_angle_bracket'
  | 'bad_frontmatter_line'
  | 'unreadable'
  | 'too_large'
  | 'duplicate_name'
  | 'cap'
  | 'scan_failed'

export interface SkillWarning {
  code: SkillWarningCode
  /** Display form: workspace-relative, `~/…`, or absolute with `/`. */
  path: string
  /** The canonical line, from `warningLine()`. No surface formats its own. */
  message: string
}

export interface SkillRoot {
  scope: SkillScope
  path: string
  exists: boolean
}

export interface SkillCatalog {
  /** Lowest precedence first. Equal roots are removed. */
  roots: SkillRoot[]
  /** Sorted by name, code-point, so every surface agrees on order. */
  skills: SkillRecord[]
  warnings: SkillWarning[]
}

/** An `Env` slice: only `HOME` decides where `~/.z1/skills` lives. */
export type Env = Record<string, string | undefined>
