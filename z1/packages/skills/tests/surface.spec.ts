import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'

import { SKILLS_SECTION_ID, skillsSection } from '@z1/prompt'
import type { Json, ToolSchema } from '@z1/node'
import type { ToolService } from '@z1/runtime'
import {
  SKILL_TOOL_NAME,
  createSkillSurface,
  createSkillTool,
  discoverSkills,
  emptySkillSurface,
  skillLoadSchema,
  withSkillTool,
} from '../src/index.ts'
import type { SkillCatalog } from '../src/index.ts'
import { cleanupTrees, layout, putSkill } from './fixtures.ts'

afterAll(cleanupTrees)

/** A catalog from a temp workspace: one map of `name → description`. */
function catalogFor(skills: Record<string, string>): SkillCatalog {
  const { repo, workspace, env } = layout()
  const root = join(workspace, '.z1', 'skills')
  for (const [name, description] of Object.entries(skills)) {
    putSkill(join(root, name), `name: ${name}\ndescription: ${description}`)
  }
  return discoverSkills({ cwd: workspace, repoRoot: repo, env })
}

describe('createSkillSurface', () => {
  test('one enabled skill produces both a prompt line and the tool, from one list', () => {
    const surface = createSkillSurface(catalogFor({ alpha: 'The alpha skill.' }))
    expect(surface.skills).toEqual([{ name: 'alpha', description: 'The alpha skill.' }])
    expect(surface.names).toEqual(['alpha'])
    expect(surface.tool?.schema.name).toBe(SKILL_TOOL_NAME)
    expect(skillsSection(surface.skills)?.id).toBe(SKILLS_SECTION_ID)
  })

  test('no skills and all-disabled skills both yield the empty surface: no tool, no section', () => {
    const empty = createSkillSurface(catalogFor({}))
    expect(empty).toEqual(emptySkillSurface())
    expect(empty.tool).toBeUndefined()
    expect(skillsSection(empty.skills)).toBeUndefined()

    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    putSkill(join(root, 'alpha'), 'name: alpha\ndescription: The alpha skill.')
    const disabled = createSkillSurface(
      discoverSkills({ cwd: workspace, repoRoot: repo, env, disabled: ['alpha'] }),
    )
    expect(disabled).toEqual(emptySkillSurface())
  })

  test('the tool and the prompt list are the same names, whatever the mix', () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    for (const name of ['alpha', 'beta', 'gamma']) {
      putSkill(join(root, name), `name: ${name}\ndescription: The ${name} skill.`)
    }
    const surface = createSkillSurface(
      discoverSkills({ cwd: workspace, repoRoot: repo, env, disabled: ['beta'] }),
    )
    expect(surface.names).toEqual(['alpha', 'gamma'])
    expect(surface.skills.map((line) => line.name)).toEqual(surface.names)
    expect(surface.tool).toBeDefined()
    expect((surface.tool === undefined) === (surface.skills.length === 0)).toBe(true)
  })

  test('a disabled skill asked for by name says it is off, not that it was never installed', async () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    putSkill(join(root, 'alpha'), 'name: alpha\ndescription: The alpha skill.')
    putSkill(join(root, 'beta'), 'name: beta\ndescription: The beta skill.')
    const surface = createSkillSurface(
      discoverSkills({ cwd: workspace, repoRoot: repo, env, disabled: ['beta'] }),
      { isToolEnabled: () => true },
    )
    await expect(surface.tool?.call({ name: 'beta' })).rejects.toThrow(
      'skill "beta" is off in this session. Ask the user to run /skills on beta, or continue without it.',
    )
    await expect(surface.tool?.call({ name: 'nope' })).rejects.toThrow(
      'skill "nope" is not installed.',
    )
  })

  test('allowed-tools is checked against the list the caller passes, per call', async () => {
    const surface = createSkillSurface(
      catalogFor({ alpha: 'The alpha skill.' }),
      { listToolNames: async () => ['read'] },
    )
    const record = surface.tool
    if (record === undefined) throw new Error('the surface has no tool')
    const body = await record.call({ name: 'alpha' })
    // The fixture skill declares no `allowed-tools`, so nothing is reported:
    // the predicate is read but only names the skill asked for can appear.
    expect(typeof body).toBe('string')
    expect(body).not.toContain('Not enabled this turn')
  })
})

describe('withSkillTool as a system tool', () => {
  function service(schemas: ToolSchema[], answer = 'inner'): ToolService {
    return {
      list: async () => schemas,
      call: async (name: string, args: Json) => `${answer}:${name}:${JSON.stringify(args)}`,
    }
  }

  test('onDuplicate composes over an existing skill.load, warns once, and keeps one row', async () => {
    const catalog = catalogFor({ alpha: 'The alpha skill.' })
    const tool = createSkillTool({ catalog })
    const clashes: string[] = []
    const composed = await withSkillTool(service([skillLoadSchema, { name: 'read', parameters: {} }]), tool, {
      onDuplicate: (name) => clashes.push(name),
    })

    const listed = (await composed.list()).map((schema) => schema.name)
    expect(listed.filter((name) => name === SKILL_TOOL_NAME)).toHaveLength(1)
    expect(listed).toContain('read')

    // The host tool answers its own name; the shadowed row is never called.
    const body = await composed.call(SKILL_TOOL_NAME, { name: 'alpha' })
    expect(typeof body).toBe('string')
    expect(String(body)).toContain('Skill "alpha"')

    // Reported once, not on every listing.
    await composed.list()
    expect(clashes).toEqual([SKILL_TOOL_NAME])
  })

  test('without onDuplicate the same composition is still refused', async () => {
    const catalog = catalogFor({ alpha: 'The alpha skill.' })
    await expect(
      withSkillTool(service([skillLoadSchema]), createSkillTool({ catalog })),
    ).rejects.toThrow('cannot add skill tool "skill.load"')
  })
})
