import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Test scaffolding: temporary trees under the OS temp directory, one per test,
 * removed afterwards. Nothing here touches the repository, and the real
 * Anthropic fixtures are only ever copied read-only into one of these trees.
 */
const created: string[] = []

export function tempTree(prefix = 'z1-skills-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  created.push(directory)
  return directory
}

export function putFile(path: string, content: string | Buffer): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

/** A skill directory with a `SKILL.md` built from the given frontmatter block. */
export function putSkill(directory: string, frontmatter: string, body = '# Body\n'): string {
  return putFile(join(directory, 'SKILL.md'), `---\n${frontmatter}\n---\n${body}`)
}

export function readText(path: string): string {
  return readFileSync(path, 'utf8')
}

export function cleanupTrees(): void {
  for (const directory of created) rmSync(directory, { recursive: true, force: true })
  created.length = 0
}

export interface Layout {
  home: string
  repo: string
  workspace: string
  env: Record<string, string>
}

/**
 * One home, one repository and one workspace, all empty. `env.HOME` is the only
 * variable discovery reads, so nothing leaks in from the machine running it.
 */
export function layout(): Layout {
  const home = tempTree('z1-skills-home-')
  const repo = tempTree('z1-skills-repo-')
  const workspace = join(tempTree('z1-skills-ws-'), 'workspace')
  mkdirSync(workspace, { recursive: true })
  return { home, repo, workspace, env: { HOME: home } }
}

export const HOME_SKILLS = '.z1/skills'

/** The real Anthropic fixture pack. Absent on a fresh machine. */
export const FIXTURE_ROOT =
  process.env['Z1_SKILLS_FIXTURES'] ??
  'C:/Users/oleksii/AppData/Local/Temp/z2q-fixtures/anthropic-skills/skills'

/** A read-only copy of one fixture skill inside a temporary tree. */
export function copyFixture(name: string): string | undefined {
  const parent = tempTree('z1-skills-fixture-')
  try {
    cpSync(join(FIXTURE_ROOT, name), join(parent, name), { recursive: true })
  } catch {
    return undefined
  }
  return join(parent, name)
}

export function hasFixtures(): boolean {
  try {
    readFileSync(join(FIXTURE_ROOT, 'frontend-design', 'SKILL.md'))
    return true
  } catch {
    return false
  }
}

export const SKIP_MESSAGE = `real skill fixtures are not available at ${FIXTURE_ROOT}; set Z1_SKILLS_FIXTURES`
