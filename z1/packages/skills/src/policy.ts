import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { homeOf } from './home.ts'
import type { Env, SkillState } from './types.ts'

/**
 * The per-skill on/off overlay: `~/.config/z1/skills.json`.
 *
 * Only `disabled` is storable. Absent means enabled, so a skill installed after
 * the file was written is on without a migration, and there is exactly one
 * switch per skill: `/skills off <name>` removes it from the list and refuses
 * its body, while `/tools off skill.load` removes the capability entirely.
 */
export const SKILL_PREFERENCES_SCHEMA_VERSION = 1

export interface SkillDecision {
  state: 'disabled'
  at: number
}

export interface SkillPreferences {
  schemaVersion: typeof SKILL_PREFERENCES_SCHEMA_VERSION
  updatedAt: number
  skills: Record<string, SkillDecision>
}

export interface SkillPreferencesRead {
  path: string
  preferences: SkillPreferences
  /** The disabled names, in file order: what discovery needs. */
  disabled: string[]
  /** True when the file exists but could not be read or parsed. */
  degraded: boolean
  /** Human lines in the `skills · …` register, ready to print. */
  problems: string[]
}

export interface SkillPreferencesOptions {
  env?: Env
  path?: string
  now?: number
}

/** `Z1_SKILLS_FILE`, else `$XDG_CONFIG_HOME/z1/skills.json`, else `~/.config/z1/skills.json`. */
export function skillPreferencesPath(options: SkillPreferencesOptions = {}): string {
  const explicit = options.path?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const env = options.env ?? {}
  const fromEnv = env['Z1_SKILLS_FILE']?.trim()
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  const configHome = env['XDG_CONFIG_HOME']?.trim()
  if (configHome !== undefined && configHome !== '') return join(configHome, 'z1', 'skills.json')
  return join(homeOf(env), '.config', 'z1', 'skills.json')
}

export function emptySkillPreferences(now = 0): SkillPreferences {
  return { schemaVersion: SKILL_PREFERENCES_SCHEMA_VERSION, updatedAt: now, skills: {} }
}

/** The line a degraded overlay prints. The CLI adds nothing of its own. */
export function skillPreferencesProblem(path: string, why: string): string {
  return `skills · preferences are not readable (${path}): ${why} · run /skills reset to repair`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function whyOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Reads the overlay. A missing file is not a problem: it is the fresh-machine
 * case. An unreadable or malformed one degrades to "nothing is disabled" plus a
 * `skills · …` line, because silently turning a skill on is the one failure this
 * file exists to prevent.
 */
export function readSkillPreferences(
  options: SkillPreferencesOptions = {},
): SkillPreferencesRead {
  const path = skillPreferencesPath(options)
  const problems: string[] = []
  const preferences = emptySkillPreferences(options.now ?? 0)

  if (!existsSync(path)) {
    return { path, preferences, disabled: [], degraded: false, problems }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return {
      path,
      preferences,
      disabled: [],
      degraded: true,
      problems: [skillPreferencesProblem(path, whyOf(error))],
    }
  }

  if (!isRecord(parsed) || !isRecord(parsed['skills'])) {
    return {
      path,
      preferences,
      disabled: [],
      degraded: true,
      problems: [skillPreferencesProblem(path, 'the file is not a skills object')],
    }
  }

  const updatedAt = typeof parsed['updatedAt'] === 'number' ? parsed['updatedAt'] : 0
  const skills: Record<string, SkillDecision> = {}
  for (const [name, raw] of Object.entries(parsed['skills'])) {
    const state = isRecord(raw) ? raw['state'] : undefined
    if (state !== 'disabled') {
      // Kept, never dropped: dropping a decision a newer version wrote would
      // silently re-enable a skill the user turned off.
      if (state !== undefined) {
        problems.push(`skills · skill "${name}" has state ${JSON.stringify(state)} · kept as disabled`)
      }
    }
    const at = isRecord(raw) && typeof raw['at'] === 'number' ? raw['at'] : updatedAt
    skills[name] = { state: 'disabled', at }
  }

  return {
    path,
    preferences: { schemaVersion: SKILL_PREFERENCES_SCHEMA_VERSION, updatedAt, skills },
    disabled: Object.keys(skills),
    degraded: false,
    problems,
  }
}

/** Replaces the file in one rename, so a reader never sees a half-written one. */
function persist(preferences: SkillPreferences, path: string): SkillPreferences {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp`
  writeFileSync(temporary, `${JSON.stringify(preferences, null, 2)}\n`, 'utf8')
  renameSync(temporary, path)
  return preferences
}

/**
 * Writes decisions made in memory over a fresh read, so a `/skills off` in one
 * session cannot erase a `/skills off` in another. Entries the caller did not
 * mention survive; an `enabled` state is a removal, because enabled is the
 * absence of an entry.
 */
export function saveSkillStates(
  changes: Readonly<Record<string, SkillState>>,
  options: SkillPreferencesOptions = {},
): SkillPreferences {
  const read = readSkillPreferences(options)
  const skills: Record<string, SkillDecision> = { ...read.preferences.skills }
  const at = options.now ?? Date.now()
  for (const [name, state] of Object.entries(changes)) {
    if (state === 'enabled') delete skills[name]
    else skills[name] = { state: 'disabled', at }
  }
  const next: SkillPreferences = {
    schemaVersion: SKILL_PREFERENCES_SCHEMA_VERSION,
    updatedAt: at,
    skills,
  }
  return persist(next, read.path)
}

/**
 * Whole-file write for `/skills reset` and for a repair: `skills` replaces every
 * entry instead of merging into it, which is what "reset" has to mean.
 */
export function writeSkillPreferences(
  preferences: SkillPreferences,
  options: SkillPreferencesOptions = {},
): SkillPreferences {
  const path = skillPreferencesPath(options)
  return persist(
    {
      schemaVersion: SKILL_PREFERENCES_SCHEMA_VERSION,
      updatedAt: preferences.updatedAt,
      skills: preferences.skills,
    },
    path,
  )
}

/** Rewrites the file empty: the repair for a corrupt overlay. */
export function resetSkillPreferences(options: SkillPreferencesOptions = {}): SkillPreferences {
  return writeSkillPreferences(emptySkillPreferences(options.now ?? Date.now()), options)
}

export function skillState(preferences: SkillPreferences, name: string): SkillState {
  return preferences.skills[name] === undefined ? 'enabled' : 'disabled'
}

/** The in-memory half of `saveSkillStates`, for a state object that batches. */
export function withSkillState(
  preferences: SkillPreferences,
  name: string,
  state: SkillState,
  now = Date.now(),
): SkillPreferences {
  const skills: Record<string, SkillDecision> = { ...preferences.skills }
  if (state === 'enabled') delete skills[name]
  else skills[name] = { state: 'disabled', at: now }
  return {
    schemaVersion: SKILL_PREFERENCES_SCHEMA_VERSION,
    updatedAt: now,
    skills,
  }
}
