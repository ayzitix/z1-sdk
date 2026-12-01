import { readdirSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { findRepoRoot } from '@z1/session'

import { parseFrontmatter } from './frontmatter.ts'
import { homeOf } from './home.ts'
import { readSkillPreferences } from './policy.ts'
import type {
  Env,
  SkillCatalog,
  SkillRecord,
  SkillRoot,
  SkillScope,
  SkillState,
  SkillWarning,
  SkillWarningCode,
} from './types.ts'

/** The only file that makes a directory a skill. */
export const SKILL_FILE_NAME = 'SKILL.md'

/** A `SKILL.md` larger than this is skipped instead of read. */
export const MAX_SKILL_FILE_BYTES = 262144

/** At most this many `SKILL.md` files are recorded from one root. */
export const MAX_SKILLS_PER_ROOT = 500

/** `skills/<group>/<name>` is the deepest shape discovery looks at. */
export const MAX_SKILL_DEPTH = 2

export const MAX_SKILL_NAME_LENGTH = 64

/**
 * A longer description is cut to this length, never refused: the prompt clips
 * every description to 160 characters before the model reads it
 * (`clipSkillDescription` in `@z1/prompt`), so a long one costs nothing there —
 * while skipping the skill would cost the skill itself.
 */
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024

export const MAX_SKILL_LICENSE_LENGTH = 200
export const MAX_SKILL_ALLOWED_TOOLS = 64

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function realpathOf(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

function keyOf(path: string): string {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export interface DisplayPathOptions {
  /** The run's workspace: a path inside it is printed relative to it. */
  cwd: string
  home?: string
}

/**
 * The one path form a warning line carries: workspace-relative inside the
 * workspace, `~/…` under the home directory, absolute otherwise, always with
 * `/` separators so a Windows path reads the same as a POSIX one.
 */
export function displayPath(path: string, options: DisplayPathOptions): string {
  const target = resolve(path)
  const cwd = resolve(options.cwd)
  if (isInside(cwd, target)) return toPosix(relative(cwd, target))
  if (options.home !== undefined) {
    const home = resolve(options.home)
    if (target === home) return '~'
    if (isInside(home, target)) return `~/${toPosix(relative(home, target))}`
  }
  return toPosix(target)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Builds the one line a warning is shown as. `cap` and `scan_failed` name a
 * root, every other code names the file it skipped; the duplicate case is a
 * warning about a live skill, so its reason carries both absolute paths.
 */
function makeWarning(
  code: SkillWarningCode,
  path: string,
  reason: string,
  fix: string,
): SkillWarning {
  const head = code === 'cap' || code === 'scan_failed' ? 'root' : 'skipped'
  return { code, path, message: `${head} ${path}: ${reason} · ${fix}` }
}

/** The canonical warning line. Every surface prints this and nothing else. */
export function warningLine(warning: SkillWarning): string {
  return warning.message
}

export interface SkillRootsInput {
  cwd: string
  /** Defaults to `findRepoRoot(cwd)`; omitted when there is no repository. */
  repoRoot?: string
  env?: Env
}

/**
 * Roots are ordered from lowest to highest precedence. Within each project
 * directory layout, the nearer workspace wins. Equal directories are scanned
 * once and keep the first scope.
 */
export function skillRoots(input: SkillRootsInput): SkillRoot[] {
  const env = input.env ?? {}
  const home = homeOf(env)
  const repoRoot = input.repoRoot ?? findRepoRoot(input.cwd)
  const candidates: { scope: SkillScope; path: string }[] = [
    { scope: 'user', path: join(home, '.z1', 'skills') },
  ]
  if (repoRoot !== undefined) {
    candidates.push({ scope: 'project', path: join(repoRoot, 'skills') })
  }
  candidates.push({ scope: 'workspace', path: join(input.cwd, 'skills') })
  if (repoRoot !== undefined) {
    candidates.push({ scope: 'project', path: join(repoRoot, '.z1', 'skills') })
  }
  candidates.push({ scope: 'workspace', path: join(input.cwd, '.z1', 'skills') })

  const seen = new Set<string>()
  const roots: SkillRoot[] = []
  for (const candidate of candidates) {
    const key = keyOf(realpathOf(candidate.path) ?? resolve(candidate.path))
    if (seen.has(key)) continue
    seen.add(key)
    roots.push({ scope: candidate.scope, path: resolve(candidate.path), exists: isDirectory(candidate.path) })
  }
  return roots
}

/** Relative paths of a skill's resource files, sorted, `SKILL.md` excluded. */
export function listSkillFiles(directory: string): string[] {
  const found: string[] = []
  const walk = (dir: string, prefix: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), relativePath)
        continue
      }
      if (relativePath === SKILL_FILE_NAME) continue
      found.push(relativePath)
    }
  }
  walk(directory, '')
  return found.sort()
}

interface FoundFile {
  path: string
  directory: string
  scope: SkillScope
  rootIndex: number
}

function hasSkillFile(directory: string): boolean {
  try {
    return statSync(join(directory, SKILL_FILE_NAME)).isFile()
  } catch {
    return false
  }
}

/**
 * Breadth-first walk of one root: depth 0 is the root itself, depth 1 is
 * `skills/<name>/`, depth 2 is `skills/<group>/<name>/`. A directory holding a
 * `SKILL.md` is a skill and is never descended into, so a skill's own
 * `examples/` can never yield a second one.
 */
function scanRoot(
  root: SkillRoot,
  rootIndex: number,
  display: (path: string) => string,
): { files: FoundFile[]; warnings: SkillWarning[] } {
  const files: FoundFile[] = []
  const warnings: SkillWarning[] = []
  const queue: { dir: string; depth: number }[] = [{ dir: root.path, depth: 0 }]

  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    let entries: Dirent[]
    try {
      entries = readdirSync(current.dir, { withFileTypes: true })
    } catch (error) {
      warnings.push(
        makeWarning(
          'scan_failed',
          display(current.dir),
          `scan failed (${messageOf(error)})`,
          'check the permissions',
        ),
      )
      continue
    }
    entries.sort((a, b) => (a.name === b.name ? 0 : a.name < b.name ? -1 : 1))

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const path = join(current.dir, entry.name)

      const directory = path
      if (entry.isSymbolicLink()) {
        try {
          statSync(path)
        } catch (error) {
          warnings.push(
            makeWarning(
              'unreadable',
              display(path),
              `unreadable (${messageOf(error)})`,
              'check the file permissions',
            ),
          )
          continue
        }
        const target = realpathOf(path)
        if (target === undefined) continue
        // A link is resolved and then contained: a skill directory outside its
        // root is not this root's skill.
        if (!isInside(root.path, target)) continue
        if (!isDirectory(target)) continue
      } else if (!entry.isDirectory()) {
        continue
      }

      if (hasSkillFile(directory)) {
        if (files.length >= MAX_SKILLS_PER_ROOT) {
          warnings.push(
            makeWarning(
              'cap',
              display(root.path),
              `${String(MAX_SKILLS_PER_ROOT)} ${SKILL_FILE_NAME} files is the cap`,
              'the rest are not discovered',
            ),
          )
          return { files, warnings }
        }
        files.push({
          path: join(directory, SKILL_FILE_NAME),
          directory,
          scope: root.scope,
          rootIndex,
        })
        continue
      }

      if (current.depth + 1 < MAX_SKILL_DEPTH) {
        queue.push({ dir: directory, depth: current.depth + 1 })
      }
    }
  }

  return { files, warnings }
}

/** One description, one line: every whitespace run becomes a single space. */
export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * The description a record keeps: at most `MAX_SKILL_DESCRIPTION_LENGTH`
 * characters. The cut never lands inside a surrogate pair, because half a
 * character is not a shorter description but a malformed one.
 */
function clipDescription(description: string): string {
  if (description.length <= MAX_SKILL_DESCRIPTION_LENGTH) return description
  const cut = description.slice(0, MAX_SKILL_DESCRIPTION_LENGTH)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

function stringField(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  return undefined
}

function listField(value: string | string[] | undefined, limit = MAX_SKILL_ALLOWED_TOOLS): string[] {
  if (value === undefined) return []
  const raw = typeof value === 'string' ? value.split(',') : value
  const seen = new Set<string>()
  const tools: string[] = []
  for (const item of raw) {
    const name = item.trim()
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    tools.push(name)
    if (tools.length >= limit) break
  }
  return tools
}

interface ReadResult {
  record: Omit<SkillRecord, 'state'> | undefined
  warning: SkillWarning | undefined
}

function readSkill(file: FoundFile, display: (path: string) => string): ReadResult {
  const shown = display(file.path)
  const fail = (code: SkillWarningCode, reason: string, fix: string): ReadResult => ({
    record: undefined,
    warning: makeWarning(code, shown, reason, fix),
  })

  let bytes: number
  try {
    bytes = statSync(file.path).size
  } catch (error) {
    return fail('unreadable', `unreadable (${messageOf(error)})`, 'check the file permissions')
  }
  if (bytes > MAX_SKILL_FILE_BYTES) {
    return fail(
      'too_large',
      `${String(bytes)} bytes is over the ${String(MAX_SKILL_FILE_BYTES)}-byte cap`,
      'split the skill into SKILL.md plus resource files',
    )
  }

  let source: string
  try {
    source = readFileSync(file.path, 'utf8')
  } catch (error) {
    return fail('unreadable', `unreadable (${messageOf(error)})`, 'check the file permissions')
  }

  const parsed = parseFrontmatter(source)
  if (!parsed.present) {
    return fail(
      'no_frontmatter',
      'no frontmatter',
      'start the file with ---, name: and description:, then ---',
    )
  }
  const first = parsed.diagnostics[0]
  if (first !== undefined) {
    return fail(
      'bad_frontmatter_line',
      `frontmatter line ${String(first.line)} is not "key: value"`,
      'quote a value that contains a colon, or indent continuation lines',
    )
  }

  const rawName = stringField(parsed.fields.get('name'))?.trim() ?? ''
  if (rawName === '') {
    return fail('missing_name', 'frontmatter has no "name"', 'add name: <kebab-case>')
  }
  if (rawName.length > MAX_SKILL_NAME_LENGTH || !SKILL_NAME.test(rawName)) {
    return fail(
      'invalid_name',
      `name "${rawName}" is not kebab-case`,
      'use lowercase letters, digits and single hyphens, up to 64 characters',
    )
  }

  const rawDescription = stringField(parsed.fields.get('description'))
  if (rawDescription === undefined || rawDescription.trim() === '') {
    return fail(
      'missing_description',
      'frontmatter has no "description"',
      'add description: <what it is for and when to use it>',
    )
  }
  const description = clipDescription(collapseWhitespace(rawDescription))
  if (description.includes('<') || description.includes('>')) {
    return fail(
      'description_angle_bracket',
      'description contains "<" or ">"',
      'remove the angle brackets; the skills list is fenced with them',
    )
  }

  const license = stringField(parsed.fields.get('license'))?.trim()
  const requirements = parsed.fields.get('requires-tools')
  const requiresTools = listField(requirements, MAX_SKILL_ALLOWED_TOOLS + 1)
  return {
    record: {
      name: rawName,
      description,
      scope: file.scope,
      path: file.path,
      directory: file.directory,
      license:
        license === undefined || license === '' ? null : license.slice(0, MAX_SKILL_LICENSE_LENGTH),
      allowedTools: listField(parsed.fields.get('allowed-tools')),
      ...((Array.isArray(requirements) || requiresTools.length > 0) && requiresTools.length <= MAX_SKILL_ALLOWED_TOOLS
        ? { requiresTools }
        : {}),
      keys: parsed.keys,
      bytes,
      files: listSkillFiles(file.directory).length,
    },
    warning: undefined,
  }
}

export interface DiscoverSkillsOptions extends SkillRootsInput {
  /**
   * Names the overlay marks `disabled`. A caller that already holds the overlay
   * (the CLI's skill state) passes it so discovery does not read the file twice.
   */
  disabled?: readonly string[]
}

/**
 * The catalog for one run: every `SKILL.md` at depth 1–2 under skill roots, the
 * near root winning a duplicate name, one warning line per broken file.
 *
 * Broken input never throws: a malformed `SKILL.md` is a warning and the walk
 * continues, because one bad skill in a user's directory must not stop the run.
 */
export function discoverSkills(input: DiscoverSkillsOptions): SkillCatalog {
  const env = input.env ?? {}
  const home = homeOf(env)
  const display = (path: string): string => displayPath(path, { cwd: input.cwd, home })
  const disabled = new Set(
    input.disabled ?? readSkillPreferences({ env }).disabled,
  )

  const roots = skillRoots(input)
  const warnings: SkillWarning[] = []
  const byName = new Map<string, { record: Omit<SkillRecord, 'state'>; rootIndex: number }>()

  for (const [rootIndex, root] of roots.entries()) {
    if (!root.exists) continue
    const scan = scanRoot(root, rootIndex, display)
    warnings.push(...scan.warnings)

    for (const file of scan.files) {
      const { record, warning } = readSkill(file, display)
      if (warning !== undefined) warnings.push(warning)
      if (record === undefined) continue

      const existing = byName.get(record.name)
      if (existing === undefined) {
        byName.set(record.name, { record, rootIndex })
        continue
      }
      // The higher-priority root wins; inside one root the first walked wins. Either way
      // the loser is named in full, because "duplicate" is useless without both
      // paths, and a same-named file in two roots is invisible otherwise.
      const keepNew = rootIndex > existing.rootIndex
      const winner = keepNew ? record : existing.record
      const loser = keepNew ? existing.record : record
      warnings.push(
        makeWarning(
          'duplicate_name',
          display(loser.path),
          `duplicate name "${record.name}": ${toPosix(resolve(winner.path))} is used, ${toPosix(resolve(loser.path))} is not`,
          'rename one of them',
        ),
      )
      if (keepNew) byName.set(record.name, { record, rootIndex })
    }
  }

  const skills: SkillRecord[] = [...byName.values()].map(({ record }) => ({
    ...record,
    state: (disabled.has(record.name) ? 'disabled' : 'enabled') satisfies SkillState,
  }))
  skills.sort((a, b) => (a.name === b.name ? 0 : a.name < b.name ? -1 : 1))

  return { roots, skills, warnings }
}
