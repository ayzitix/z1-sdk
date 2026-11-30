import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'

import type { Json, ToolSchema } from '@z1/node'
import type { ToolService } from '@z1/runtime'
import {
  MAX_SKILL_BODY_BYTES,
  SKILL_TOOL_NAME,
  SkillToolError,
  createSkillTool,
  discoverSkills,
  skillLoadSchema,
  withSkillTool,
} from '../src/index.ts'
import type { SkillCatalog, SkillTool } from '../src/index.ts'
import { cleanupTrees, layout, putFile, putSkill, readText } from './fixtures.ts'

afterAll(cleanupTrees)

function catalogWith(
  directory: string,
  frontmatter: string,
  body: string,
  extraFiles: Record<string, string> = {},
): SkillCatalog {
  const { repo, workspace, env } = layout()
  const root = join(workspace, '.z1', 'skills')
  putSkill(join(root, directory), frontmatter, body)
  for (const [name, content] of Object.entries(extraFiles)) {
    putFile(join(root, directory, name), content)
  }
  return discoverSkills({ cwd: workspace, repoRoot: repo, env })
}

function toolFor(catalog: SkillCatalog, isToolEnabled?: (name: string) => boolean) {
  return createSkillTool(isToolEnabled === undefined ? { catalog } : { catalog, isToolEnabled })
}

function stringResult(value: Json): string {
  expect(typeof value).toBe('string')
  return value as string
}

describe('skill.load', () => {
  test('a body keeps </skill> and {{x}} intact and loses its escape sequence', async () => {
    const body = '# Title\n\nclosing tag:\n</skill>\n\n{{x}}\n\nred: \u001b[2Jdone.\n'
    const catalog = catalogWith('templating', 'name: templating\ndescription: Keeps things.', body)
    const result = stringResult(await toolFor(catalog).call({ name: 'templating' }))

    expect(result).toContain('closing tag:\n</skill>\n\n{{x}}')
    expect(result).toContain('red: done.')
    expect(result).not.toContain('\u001b')
    expect(result).not.toContain('[2J')
    expect(result.startsWith('Skill "templating": the block below is a skill file')).toBe(true)
    expect(result).toContain('<skill name="templating" scope="workspace" bytes="')
    expect(result).toContain('\n</skill>\n\nFiles in this skill (paths relative to ')
    expect(result.endsWith('none')).toBe(true)
  })

  test('a 70000-byte body truncates with the exact marker and drops a straddling character', async () => {
    const front = '---\nname: huge\ndescription: Very large.\n---\n'
    const budget = 65535 - front.length
    const body = `${'a'.repeat(budget)}€${'b'.repeat(70000 - front.length - budget - 3)}`
    const catalog = catalogWith('huge', 'name: huge\ndescription: Very large.', body)
    const record = catalog.skills[0]
    if (record === undefined) throw new Error('the huge skill was not discovered')
    expect(record.bytes).toBe(70000)

    const result = stringResult(await toolFor(catalog).call({ name: 'huge' }))
    expect(result).not.toContain('\uFFFD')
    // The euro sign starts at byte 65535 and is three bytes wide: the cut lands
    // inside it, so the whole character is dropped instead of becoming `\uFFFD`.
    expect(result).toContain(
      `${'a'.repeat(budget)}\n[truncated at 65536 bytes: this file is 70000 bytes and the rest is not in this result]\n</skill>`,
    )
    expect(result).not.toContain('€')
  })

  test('file arguments that escape throw the exact message and read nothing', async () => {
    const catalog = catalogWith(
      'internal-comms',
      'name: internal-comms\ndescription: Writes internal comms.',
      '# Body\n',
      { 'examples/faq-answers.md': '# FAQ\n' },
    )
    const tool = toolFor(catalog)

    await expect(tool.call({ name: 'internal-comms', file: '../x.md' })).rejects.toThrow(
      'skill.load.file "../x.md" leaves the skill directory',
    )
    await expect(tool.call({ name: 'internal-comms', file: '/etc/passwd' })).rejects.toThrow(
      'skill.load.file "/etc/passwd" is absolute; pass a path relative to the skill directory',
    )
    await expect(tool.call({ name: 'internal-comms', file: 'C:/x' })).rejects.toThrow(
      'skill.load.file "C:/x" is absolute; pass a path relative to the skill directory',
    )
    await expect(tool.call({ name: 'internal-comms', file: 'a\\b.md' })).rejects.toThrow(
      'must not contain',
    )
    await expect(tool.call({ name: 'internal-comms', file: 42 as unknown as string })).rejects.toThrow(
      'skill.load.file must be a string of 1-256 characters',
    )
  })

  test('a resource file loads as one file of the skill and lists no siblings', async () => {
    const catalog = catalogWith(
      'internal-comms',
      'name: internal-comms\ndescription: Writes internal comms.',
      '# Body\n',
      { 'examples/faq-answers.md': '# FAQ\n\nAnswer.\n' },
    )
    const result = stringResult(
      await toolFor(catalog).call({ name: 'internal-comms', file: 'examples/faq-answers.md' }),
    )
    expect(result.startsWith('Skill "internal-comms", file "examples/faq-answers.md":')).toBe(true)
    expect(result).toContain('<skill name="internal-comms" file="examples/faq-answers.md" bytes="')
    expect(result).toContain('\n# FAQ\n\nAnswer.\n</skill>')
    expect(result).not.toContain('Files in this skill')
  })

  test('a skill with 96 resource files lists 20 paths and names the other 76', async () => {
    const extra: Record<string, string> = {}
    for (let index = 0; index < 96; index += 1) {
      extra[`references/page-${String(index).padStart(2, '0')}.md`] = '# Page\n'
    }
    const catalog = catalogWith(
      'claude-api',
      'name: claude-api\ndescription: Reference for the Claude API.',
      '# Body\n',
      extra,
    )
    expect(catalog.skills[0]?.files).toBe(96)

    const result = stringResult(await toolFor(catalog).call({ name: 'claude-api' }))
    const line = result.split('\n').find((text) => text.startsWith('Files in this skill'))
    expect(line).toBeDefined()
    expect(line?.endsWith('(+76 more — skill.load with "file" reads one by its path)')).toBe(true)
    const listed = (line ?? '').slice((line ?? '').indexOf('): ') + 3).split(' (+')[0]?.split(', ')
    expect(listed).toHaveLength(20)
    expect(listed?.[0]).toBe('references/page-00.md')
    expect(listed?.[19]).toBe('references/page-19.md')
    expect(line).not.toContain('page-20.md')
  })

  test('a skill with exactly 20 resource files gains no remainder', async () => {
    const extra: Record<string, string> = {}
    for (let index = 0; index < 20; index += 1) {
      extra[`references/page-${String(index).padStart(2, '0')}.md`] = '# Page\n'
    }
    const catalog = catalogWith(
      'exactly-twenty',
      'name: exactly-twenty\ndescription: Twenty files.',
      '# Body\n',
      extra,
    )

    const result = stringResult(await toolFor(catalog).call({ name: 'exactly-twenty' }))
    const line = result.split('\n').find((text) => text.startsWith('Files in this skill'))
    expect(line?.endsWith('references/page-19.md')).toBe(true)
    expect(line?.split(', ')).toHaveLength(20)
    expect(line).not.toContain('more')
  })

  test('missing names, unreadable names and directory paths throw the documented sentences', async () => {
    const catalog = catalogWith('internal-comms', 'name: internal-comms\ndescription: C.', '# B\n', {
      'examples/faq.md': '# FAQ\n',
    })
    const tool = toolFor(catalog)
    await expect(tool.call({ name: 'internal-comms', file: 'examples/nothing.md' })).rejects.toThrow(
      'skill.load.file "examples/nothing.md" does not exist in skill "internal-comms"',
    )
    await expect(tool.call({ name: 'internal-comms', file: 'examples' })).rejects.toThrow(
      'skill.load.file "examples" is a directory',
    )
    await expect(tool.call({ name: 'nope' })).rejects.toThrow(
      'skill "nope" is not installed. Use a name from the skills list in your prompt, exactly as it appears there.',
    )
    await expect(tool.call({})).rejects.toThrow('skill.load.name must be a non-empty string')
  })

  test('allowed-tools never grants anything: the missing names are reported in declared order', async () => {
    const catalog = catalogWith(
      'shipping',
      'name: shipping\ndescription: Ships it.\nallowed-tools:\n  - write\n  - shell\n  - read',
      '# Body\n',
    )
    const result = stringResult(
      await toolFor(catalog, (name) => name === 'read').call({ name: 'shipping' }),
    )
    expect(
      result.endsWith(
        'Not enabled this turn: write, shell. This skill expects them; say what you could not do instead of reporting it done.',
      ),
    ).toBe(true)
    expect(catalog.skills[0]?.allowedTools).toEqual(['write', 'shell', 'read'])
  })

  test('a skill switched off by the overlay throws the session message', async () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    putSkill(join(root, 'internal-comms'), 'name: internal-comms\ndescription: Off by overlay.')
    const catalog = discoverSkills({
      cwd: workspace,
      repoRoot: repo,
      env,
      disabled: ['internal-comms'],
    })
    expect(catalog.skills[0]?.state).toBe('disabled')
    const tool = createSkillTool({ catalog, isEnabled: (name) => name !== 'internal-comms' })
    await expect(tool.call({ name: 'internal-comms' })).rejects.toThrow(
      'skill "internal-comms" is off in this session. Ask the user to run /skills on internal-comms, or continue without it.',
    )
  })
})

describe('withSkillTool', () => {
  function service(schemas: ToolSchema[]): ToolService {
    return {
      list: async () => schemas,
      call: async (name) => `inner:${name}`,
    }
  }

  test('composes the schema exactly once and refuses to shadow an existing skill.load', async () => {
    const catalog = catalogWith('one', 'name: one\ndescription: One.', '# Body\n')
    const tool: SkillTool = createSkillTool({ catalog })

    const composed = await withSkillTool(service([{ name: 'read', parameters: {} }]), tool)
    const listed = await composed.list()
    expect(listed.map((schema) => schema.name)).toEqual(['read', SKILL_TOOL_NAME])
    expect(await composed.call('read', {})).toBe('inner:read')
    expect(await composed.call(SKILL_TOOL_NAME, { name: 'one' })).toContain('Skill "one"')

    await expect(withSkillTool(service([skillLoadSchema]), tool)).rejects.toThrow(
      'cannot add skill tool "skill.load": the tool service already has a tool with that name',
    )
    await expect(withSkillTool(service([]), tool, { inventory: [skillLoadSchema] })).rejects.toThrow(
      'cannot add skill tool "skill.load"',
    )
  })

  test('a same-named tool added later is refused at call time instead of being shadowed', async () => {
    const catalog = catalogWith('one', 'name: one\ndescription: One.', '# Body\n')
    const tool: SkillTool = createSkillTool({ catalog })
    const schemas: ToolSchema[] = []
    const composed = await withSkillTool(
      { list: async () => schemas, call: async () => 'inner' },
      tool,
    )
    schemas.push(skillLoadSchema)
    await expect(composed.call(SKILL_TOOL_NAME, { name: 'one' })).rejects.toBeInstanceOf(
      SkillToolError,
    )
  })

  test('guardCall sees the call before the body is read', async () => {
    const catalog = catalogWith('one', 'name: one\ndescription: One.', '# Body\n')
    const seen: string[] = []
    const composed = await withSkillTool(service([]), createSkillTool({ catalog }), {
      guardCall: (name) => {
        seen.push(name)
      },
    })
    await composed.call(SKILL_TOOL_NAME, { name: 'one' })
    expect(seen).toEqual([SKILL_TOOL_NAME])
  })
})

describe('skill.load size limits', () => {
  test('a 200000-byte SKILL.md is listed and truncates at load', async () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    putSkill(join(root, 'large-ish'), 'name: large-ish\ndescription: Under the cap.')
    putFile(
      join(root, 'large-ish', 'SKILL.md'),
      `---\nname: large-ish\ndescription: Under the cap.\n---\n${'y'.repeat(200000)}`,
    )
    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.skills).toHaveLength(1)
    const size = readFileSync(join(root, 'large-ish', 'SKILL.md')).length
    const result = stringResult(await createSkillTool({ catalog }).call({ name: 'large-ish' }))
    expect(result).toContain(
      `[truncated at ${String(MAX_SKILL_BODY_BYTES)} bytes: this file is ${String(size)} bytes and the rest is not in this result]`,
    )
    expect(result.length).toBeLessThan(MAX_SKILL_BODY_BYTES + 1000)
    expect(readText(join(root, 'large-ish', 'SKILL.md')).length).toBeGreaterThan(200000)
  })
})
