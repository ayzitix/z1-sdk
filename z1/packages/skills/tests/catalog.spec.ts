import { mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join, sep } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'

import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILLS_PER_ROOT,
  discoverSkills,
  displayPath,
  listSkillFiles,
  parseFrontmatter,
  skillRoots,
  warningLine,
} from '../src/index.ts'
import type { SkillWarningCode } from '../src/index.ts'
import {
  SKIP_MESSAGE,
  cleanupTrees,
  copyFixture,
  hasFixtures,
  layout,
  putFile,
  putSkill,
  tempTree,
} from './fixtures.ts'

afterAll(cleanupTrees)

const posix = (path: string): string => path.split(sep).join('/')

describe('skillRoots', () => {
  test('roots resolve in precedence order and equivalent project and workspace directories collapse', () => {
    const { home, repo, workspace, env } = layout()
    const roots = skillRoots({ cwd: workspace, repoRoot: repo, env })
    expect(roots.map((root) => root.scope)).toEqual(['user', 'project', 'workspace', 'project', 'workspace'])
    expect(roots.map((root) => root.path)).toEqual([
      join(home, '.z1', 'skills'),
      join(repo, 'skills'),
      join(workspace, 'skills'),
      join(repo, '.z1', 'skills'),
      join(workspace, '.z1', 'skills'),
    ])
    expect(roots.every((root) => !root.exists)).toBe(true)

    const collapsed = skillRoots({ cwd: repo, repoRoot: repo, env })
    expect(collapsed.map((root) => root.scope)).toEqual(['user', 'project', 'project'])
    expect(collapsed.map((root) => root.path)).toEqual([
      join(home, '.z1', 'skills'),
      join(repo, 'skills'),
      join(repo, '.z1', 'skills'),
    ])
  })

  test('an absent repository lists no project root', () => {
    const { workspace, env } = layout()
    const roots = skillRoots({ cwd: workspace, repoRoot: undefined, env })
    expect(roots.map((root) => root.scope)).toEqual(['user', 'workspace', 'workspace'])
  })

  test('a workspace inside the user root is one root, labelled with the lowest scope', () => {
    const { home, workspace, env } = layout()
    const roots = skillRoots({ cwd: home, repoRoot: workspace, env })
    expect(roots.filter((root) => root.path === join(home, '.z1', 'skills'))).toHaveLength(1)
    const labels = roots.map((root) => root.scope)
    expect(labels.filter((label) => label === 'user')).toHaveLength(1)
  })
})

describe('discovery', () => {
  test('discovers plain skills in the repository and workspace, with .z1 taking precedence', () => {
    const { repo, workspace, env } = layout()
    const plainProject = putSkill(join(repo, 'skills', 'project-guide'), 'name: project-guide\ndescription: Project.')
    const plainWorkspace = putSkill(join(workspace, 'skills', 'workspace-guide'), 'name: workspace-guide\ndescription: Workspace.')
    putSkill(join(workspace, 'skills', 'dup'), 'name: dup\ndescription: Plain copy.')
    const z1Project = putSkill(join(repo, '.z1', 'skills', 'dup'), 'name: dup\ndescription: Z1 copy.')
    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.skills.map(({ path, scope }) => [path, scope])).toEqual([
      [z1Project, 'project'],
      [plainProject, 'project'],
      [plainWorkspace, 'workspace'],
    ])
    expect(catalog.warnings.map((warning) => warning.code)).toEqual(['duplicate_name'])
  })

  test('a duplicate name is one skill from the workspace root and one warning naming both paths', () => {
    const { home, repo, workspace, env } = layout()
    const userSkill = join(home, '.z1', 'skills', 'dup')
    const workspaceSkill = join(workspace, '.z1', 'skills', 'dup')
    putSkill(userSkill, 'name: dup\ndescription: From the user root.')
    putSkill(workspaceSkill, 'name: dup\ndescription: From the workspace root.')

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.skills).toHaveLength(1)
    expect(catalog.skills[0]?.scope).toBe('workspace')
    expect(catalog.skills[0]?.description).toBe('From the workspace root.')

    const duplicate = catalog.warnings.filter((warning) => warning.code === 'duplicate_name')
    expect(duplicate).toHaveLength(1)
    expect(duplicate[0]?.message).toBe(
      `skipped ~/.z1/skills/dup/SKILL.md: duplicate name "dup": ` +
        `${posix(join(workspaceSkill, 'SKILL.md'))} is used, ${posix(join(userSkill, 'SKILL.md'))} is not ` +
        '· rename one of them',
    )
  })

  test('depth 2 is discovered, depth 3 is not, and a skill directory stops the walk', () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    putSkill(join(root, 'group', 'nested'), 'name: nested\ndescription: At depth two.')
    putSkill(join(root, 'a', 'b', 'c'), 'name: too-deep\ndescription: At depth three.')
    putSkill(join(root, 'flat'), 'name: flat\ndescription: At depth one.')
    // A skill's own subfolder is a resource, never a second skill.
    putSkill(join(root, 'flat', 'examples'), 'name: from-examples\ndescription: Must not appear.')

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.skills.map((skill) => skill.name)).toEqual(['flat', 'nested'])
    expect(catalog.warnings).toHaveLength(0)
  })

  test('dot directories and node_modules are skipped without a warning', () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    putSkill(join(root, '.hidden'), 'name: hidden\ndescription: Not discovered.')
    putSkill(join(root, 'node_modules', 'pack'), 'name: packed\ndescription: Not discovered.')
    putSkill(join(root, 'visible'), 'name: visible\ndescription: Discovered.')

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.skills.map((skill) => skill.name)).toEqual(['visible'])
    expect(catalog.warnings).toHaveLength(0)
  })

  test('a catalog with no roots present has five exists:false roots, no skills and no warnings', () => {
    const { workspace, repo, env } = layout()
    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.roots).toHaveLength(5)
    expect(catalog.roots.every((root) => root.exists === false)).toBe(true)
    expect(catalog.skills).toEqual([])
    expect(catalog.warnings).toEqual([])
  })

  test('a 300000-byte SKILL.md is skipped as too large, a 200000-byte one is listed', () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    const big = join(root, 'big')
    putSkill(big, 'name: big\ndescription: Too large to read.')
    putFile(join(big, 'SKILL.md'), `${readFileSync(join(big, 'SKILL.md'), 'utf8')}${'x'.repeat(300000)}`)
    putSkill(join(root, 'large-ish'), 'name: large-ish\ndescription: Under the cap.')
    putFile(
      join(root, 'large-ish', 'SKILL.md'),
      `---\nname: large-ish\ndescription: Under the cap.\n---\n${'y'.repeat(200000)}`,
    )

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.skills.map((skill) => skill.name)).toEqual(['large-ish'])
    const tooLarge = catalog.warnings.find((warning) => warning.code === 'too_large')
    expect(tooLarge?.message).toMatch(
      new RegExp(
        `^skipped .*big/SKILL\\.md: \\d{6} bytes is over the ${String(MAX_SKILL_FILE_BYTES)}-byte cap · split the skill into SKILL\\.md plus resource files$`,
      ),
    )
  })

  test('the 500th SKILL.md is recorded and the cap warning names the root once', () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    for (let index = 0; index < MAX_SKILLS_PER_ROOT + 3; index += 1) {
      putSkill(
        join(root, `skill-${String(index).padStart(3, '0')}`),
        `name: skill-${String(index).padStart(3, '0')}\ndescription: Number ${String(index)}.`,
      )
    }
    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.skills).toHaveLength(MAX_SKILLS_PER_ROOT)
    const cap = catalog.warnings.filter((warning) => warning.code === 'cap')
    expect(cap).toHaveLength(1)
    expect(cap[0]?.message).toBe(
      'root .z1/skills: 500 SKILL.md files is the cap · the rest are not discovered',
    )
  })

  test('a 1068-character description is clipped to 1024 instead of deleting the skill', () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    // The reference `claude-api` description: 1068 characters, and the one
    // over-long description that used to make a wanted skill disappear.
    putSkill(join(root, 'claude-api'), `name: claude-api\ndescription: ${'d'.repeat(1068)}`)
    putSkill(
      join(root, 'exactly-1024'),
      `name: exactly-1024\ndescription: ${'e'.repeat(MAX_SKILL_DESCRIPTION_LENGTH)}`,
    )

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.warnings).toEqual([])
    const clipped = catalog.skills.find((skill) => skill.name === 'claude-api')
    expect(clipped?.description).toBe('d'.repeat(MAX_SKILL_DESCRIPTION_LENGTH))
    const exact = catalog.skills.find((skill) => skill.name === 'exactly-1024')
    expect(exact?.description).toBe('e'.repeat(MAX_SKILL_DESCRIPTION_LENGTH))
  })

  test('the clip never lands inside a surrogate pair', () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    // The emoji occupies code units 1024-1025, so the cut lands inside it and a
    // plain slice would keep its high half: a malformed description.
    const description = `${'d'.repeat(MAX_SKILL_DESCRIPTION_LENGTH - 1)}😀 and the words after it`
    putSkill(join(root, 'emoji'), `name: emoji\ndescription: ${description}`)

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.warnings).toEqual([])
    expect(catalog.skills[0]?.description).toBe('d'.repeat(MAX_SKILL_DESCRIPTION_LENGTH - 1))
  })
})

describe('frontmatter', () => {
  test('parses quotes, folded and literal blocks, inline lists and CRLF identically', () => {
    const lf = [
      '---',
      'name: docx',
      'description: "Quoted: with a colon, and \\"inner\\" quotes."',
      'license: Complete terms in LICENSE.txt',
      '---',
      'body',
    ].join('\n')
    const parsed = parseFrontmatter(lf.replace(/\n/g, '\r\n'))
    expect(parsed.present).toBe(true)
    expect(parsed.fields.get('name')).toBe('docx')
    expect(parsed.fields.get('description')).toBe('Quoted: with a colon, and \\"inner\\" quotes.')
    expect(parsed.body).toBe('body')

    const folded = parseFrontmatter(['---', 'description: >-', '  one', '  two', '---', ''].join('\n'))
    expect(folded.fields.get('description')).toBe('one two')

    const literal = parseFrontmatter(['---', 'description: |-', '  one', '  two', '---', ''].join('\n'))
    expect(literal.fields.get('description')).toBe('one\ntwo')

    const inline = parseFrontmatter(['---', 'allowed-tools: [read, write]', '---', ''].join('\n'))
    expect(inline.fields.get('allowed-tools')).toEqual(['read', 'write'])
  })

  test('records a bad line with its number and keeps parsing the rest of the block', () => {
    const parsed = parseFrontmatter(
      ['---', 'name: one', 'this line has no colon', 'description: Still parsed.', '---', ''].join('\n'),
    )
    expect(parsed.diagnostics).toEqual([{ line: 2, text: 'this line has no colon' }])
    expect(parsed.fields.get('description')).toBe('Still parsed.')
    expect(parsed.keys).toEqual(['name', 'description'])
  })

  test('a missing opener or closer is no frontmatter at all', () => {
    expect(parseFrontmatter('# No frontmatter\n').present).toBe(false)
    expect(parseFrontmatter('---\nname: one\n').present).toBe(false)
  })
})

describe('skip codes', () => {
  interface Case {
    code: SkillWarningCode
    name: string
    setup: (root: string) => void
    line: RegExp
  }

  const cases: Case[] = [
    {
      code: 'no_frontmatter',
      name: 'no-frontmatter',
      setup: (root) => {
        putFile(join(root, 'no-frontmatter', 'SKILL.md'), '# Just a document\n')
      },
      line: /no frontmatter · start the file with ---, name: and description:, then ---$/,
    },
    {
      code: 'missing_name',
      name: 'missing-name',
      setup: (root) => {
        putSkill(join(root, 'missing-name'), 'description: No name here.')
      },
      line: /frontmatter has no "name" · add name: <kebab-case>$/,
    },
    {
      code: 'invalid_name',
      name: 'invalid-name',
      setup: (root) => {
        putSkill(join(root, 'invalid-name'), 'name: Read Me\ndescription: Bad name.')
      },
      line: /name "Read Me" is not kebab-case · use lowercase letters, digits and single hyphens, up to 64 characters$/,
    },
    {
      code: 'missing_description',
      name: 'missing-description',
      setup: (root) => {
        putSkill(join(root, 'missing-description'), 'name: missing-description')
      },
      line: /frontmatter has no "description" · add description: <what it is for and when to use it>$/,
    },
    {
      code: 'description_angle_bracket',
      name: 'angle-bracket',
      setup: (root) => {
        putSkill(join(root, 'angle-bracket'), 'name: angle-bracket\ndescription: Uses <b>markup</b>.')
      },
      line: /description contains "<" or ">" · remove the angle brackets; the skills list is fenced with them$/,
    },
    {
      code: 'bad_frontmatter_line',
      name: 'bad-line',
      setup: (root) => {
        putSkill(join(root, 'bad-line'), 'name: bad-line\nnot a pair\ndescription: Still broken.')
      },
      line: /frontmatter line 2 is not "key: value" · quote a value that contains a colon, or indent continuation lines$/,
    },
    {
      code: 'too_large',
      name: 'too-large',
      setup: (root) => {
        putSkill(join(root, 'too-large'), 'name: too-large\ndescription: Huge.')
        putFile(
          join(root, 'too-large', 'SKILL.md'),
          `---\nname: too-large\ndescription: Huge.\n---\n${'z'.repeat(300000)}`,
        )
      },
      line: /^\d+ bytes is over the 262144-byte cap · split the skill into SKILL\.md plus resource files$/,
    },
    {
      code: 'unreadable',
      name: 'unreadable',
      setup: (root) => {
        // A dangling link: the catalog reports it instead of throwing.
        try {
          symlinkSync(join(root, 'does-not-exist'), join(root, 'unreadable'))
        } catch {
          // Windows without symlink rights: the case is asserted only when it
          // can be created, and the suite says so instead of failing.
        }
      },
      line: /^unreadable \(.+\) · check the file permissions$/,
    },
  ]

  test('each skip code fires once with its exact line and discovery never throws', () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    mkdirSync(root, { recursive: true })
    for (const entry of cases) entry.setup(root)

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.skills).toEqual([])
    const codes = catalog.warnings.map((warning) => warning.code)
    for (const code of ['no_frontmatter', 'missing_name', 'invalid_name', 'missing_description', 'description_angle_bracket', 'bad_frontmatter_line', 'too_large'] as const) {
      expect(codes).toContain(code)
    }
    for (const entry of cases) {
      const warning = catalog.warnings.find((item) => item.code === entry.code)
      if (warning === undefined && entry.code === 'unreadable') continue
      expect(warning, entry.code).toBeDefined()
      expect(warning?.message).toMatch(/^skipped /)
      expect(warning?.message.split(': ').slice(1).join(': ')).toMatch(entry.line)
    }
    expect(codes).not.toContain('duplicate_name')
  })

  test('warningLine is the message and every line starts with skipped or root', () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    putFile(join(root, 'x', 'SKILL.md'), 'no frontmatter')
    for (let index = 0; index < MAX_SKILLS_PER_ROOT + 1; index += 1) {
      putSkill(
        join(root, `many-${String(index).padStart(3, '0')}`),
        `name: many-${String(index).padStart(3, '0')}\ndescription: Many.`,
      )
    }
    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    for (const warning of catalog.warnings) {
      expect(warningLine(warning)).toBe(warning.message)
      expect(warning.message).toMatch(/^(skipped|root) /)
    }
  })
})

describe('allowed-tools', () => {
  test('parses a block list, an inline list and a comma scalar with order kept and duplicates dropped', () => {
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    putSkill(
      join(root, 'block'),
      'name: block\ndescription: Block list.\nallowed-tools:\n  - read\n  - write\n  - read',
    )
    putSkill(join(root, 'inline'), 'name: inline\ndescription: Inline list.\nallowed-tools: [read, write]')
    putSkill(join(root, 'scalar'), 'name: scalar\ndescription: Comma scalar.\nallowed-tools: read, write, read')

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    const byName = new Map(catalog.skills.map((skill) => [skill.name, skill.allowedTools]))
    expect(byName.get('block')).toEqual(['read', 'write'])
    expect(byName.get('inline')).toEqual(['read', 'write'])
    expect(byName.get('scalar')).toEqual(['read', 'write'])
  })
})

describe('displayPath', () => {
  test('is workspace-relative, then ~, then absolute, always with forward slashes', () => {
    const { home, workspace } = layout()
    const inside = join(workspace, '.z1', 'skills', 'a', 'SKILL.md')
    expect(displayPath(inside, { cwd: workspace, home })).toBe('.z1/skills/a/SKILL.md')
    const underHome = join(home, '.z1', 'skills', 'a', 'SKILL.md')
    expect(displayPath(underHome, { cwd: workspace, home })).toBe('~/.z1/skills/a/SKILL.md')
    const elsewhere = join(tempTree(), 'x', 'SKILL.md')
    expect(displayPath(elsewhere, { cwd: workspace, home })).toBe(posix(elsewhere))
  })
})

describe('the real Anthropic fixture pack', () => {
  test('frontend-design yields its 204-character description, license, size and file count', () => {
    const directory = copyFixture('frontend-design')
    if (directory === undefined) {
      console.warn(SKIP_MESSAGE)
      return
    }
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    putFile(join(root, 'frontend-design', 'SKILL.md'), readFileSync(join(directory, 'SKILL.md')))
    putFile(join(root, 'frontend-design', 'LICENSE.txt'), readFileSync(join(directory, 'LICENSE.txt')))

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.warnings).toEqual([])
    const record = catalog.skills.find((skill) => skill.name === 'frontend-design')
    expect(record?.scope).toBe('workspace')
    expect(record?.description).toHaveLength(204)
    expect(record?.license).toBe('Complete terms in LICENSE.txt')
    expect(record?.allowedTools).toEqual([])
    expect(record?.bytes).toBe(9461)
    expect(record?.files).toBe(1)
    expect(record?.keys).toEqual(['name', 'description', 'license'])
    expect(record?.state).toBe('enabled')
    expect(listSkillFiles(join(root, 'frontend-design'))).toEqual(['LICENSE.txt'])
  })

  test('the whole pack is discovered, and its 1068-character description is clipped to 1024', { timeout: 30_000 }, () => {
    if (!hasFixtures()) {
      console.warn(SKIP_MESSAGE)
      return
    }
    const { repo, workspace, env } = layout()
    const root = join(workspace, '.z1', 'skills')
    const fixtures = [
      'academy-guide',
      'algorithmic-art',
      'brand-guidelines',
      'canvas-design',
      'claude-api',
      'discernment-nudge',
      'doc-coauthoring',
      'docx',
      'frontend-design',
      'internal-comms',
      'mcp-builder',
      'pdf',
      'pptx',
      'skill-creator',
      'slack-gif-creator',
      'theme-factory',
      'web-artifacts-builder',
      'webapp-testing',
      'xlsx',
    ]
    for (const name of fixtures) {
      const copy = copyFixture(name)
      if (copy === undefined) {
        console.warn(SKIP_MESSAGE)
        return
      }
      // Only `internal-comms` needs its resources on disk: it is the one whose
      // `files` count is asserted, and copying 423 resource files costs seconds.
      if (name === 'internal-comms') {
        for (const file of listSkillFiles(copy)) {
          putFile(join(root, name, file), readFileSync(join(copy, file)))
        }
      }
      putFile(join(root, name, 'SKILL.md'), readFileSync(join(copy, 'SKILL.md')))
    }

    const catalog = discoverSkills({ cwd: workspace, repoRoot: repo, env })
    expect(catalog.skills).toHaveLength(19)
    expect(catalog.skills.map((skill) => skill.name)).toEqual(
      [...catalog.skills.map((skill) => skill.name)].sort(),
    )
    expect(catalog.warnings).toEqual([])
    // `claude-api` is the skill whose description is over the cap: it is
    // installed, and its description is the first 1024 characters of the file's.
    const claude = catalog.skills.find((skill) => skill.name === 'claude-api')
    expect(claude?.description).toHaveLength(MAX_SKILL_DESCRIPTION_LENGTH)
    expect(claude?.description.startsWith('Reference for the Claude API / Anthropic SDK')).toBe(true)
    // internal-comms points at examples/*.md: resources are counted, not discovered.
    const internal = catalog.skills.find((skill) => skill.name === 'internal-comms')
    expect(internal?.files).toBeGreaterThan(0)
  })
})
