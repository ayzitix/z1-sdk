import type { SkillLine } from '@z1/prompt'

import { createSkillTool, type SkillTool } from './tool.ts'
import type { SkillCatalog } from './types.ts'

/**
 * One run's skills, as **one** object read by both sides of the contract: the
 * prompt lists `skills`, and the run exposes `tool` under exactly those names.
 *
 * `tool` is present if and only if `skills` is non-empty. That single
 * invariant is what keeps the prompt honest: a turn can never be told to call
 * `skill.load` by a section whose own list is empty, and a run with no skills
 * exposes no such tool and no such section. A surface is therefore created
 * once — in the runtime that composes the tool — and handed to the graph that
 * renders the section, instead of both sides re-deriving the same list.
 */
export interface SkillSurface {
  /** Enabled skills in name order: exactly the lines the prompt may list. */
  readonly skills: readonly SkillLine[]
  /** The names `tool` answers. Equal to `skills.map(s => s.name)`. */
  readonly names: readonly string[]
  /** `skill.load`, or `undefined` when this run has no skills at all. */
  readonly tool: SkillTool | undefined
}

export interface SkillSurfaceOptions {
  /** A static inventory predicate, for a caller that holds a tool snapshot. */
  isToolEnabled?: (name: string) => boolean
  /**
   * The live inventory to compare `allowed-tools` against, awaited when a body
   * is loaded. A runtime passes the run's own tool list here; a caller with a
   * snapshot passes `isToolEnabled` instead.
   */
  listToolNames?: () => Promise<readonly string[]>
  /** Body cap, for a test that wants a small one. */
  maxBytes?: number
}

/** A run with no skills: no lines, no names, no tool. */
export function emptySkillSurface(): SkillSurface {
  return { skills: [], names: [], tool: undefined }
}

/**
 * The surface for `catalog`: enabled skills become prompt lines in name order,
 * and the same names become the tool's answerable set. A disabled skill stays
 * in the catalog the tool holds, so asking for one by name still says it is off
 * in this session rather than pretending it was never installed.
 */
export function createSkillSurface(
  catalog: SkillCatalog,
  options: SkillSurfaceOptions = {},
): SkillSurface {
  const enabled = catalog.skills.filter((skill) => skill.state === 'enabled')
  if (enabled.length === 0) return emptySkillSurface()

  const skills: SkillLine[] = enabled.map((skill) => ({
    name: skill.name,
    description: skill.description,
  }))
  const names = skills.map((line) => line.name)
  return {
    skills,
    names,
    tool: createSkillTool({
      catalog,
      isEnabled: (name) => names.includes(name),
      ...options,
    }),
  }
}
