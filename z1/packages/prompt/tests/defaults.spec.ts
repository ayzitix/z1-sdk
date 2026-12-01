import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import {
  buildPrompt,
  DEFAULT_SECTIONS,
  PROMPT_VERSION,
  ROLE_SECTIONS,
  type PromptSection,
  type RoleId,
} from '../src/index.ts'
import { section } from './helpers.ts'

const ROLES: readonly RoleId[] = ['planner', 'coder', 'reviewer', 'summarizer', 'judge', 'router']

const CORE_HEADINGS = [
  '## Language',
  '## Success',
  '## Safety',
  '## Working context',
  '## Current facts',
  '## Autonomy',
  '## Plan',
  '## Doing tasks',
  '## Editing',
  '## Failure',
  '## Memory',
  '## Writing for the user',
  '## Output',
]

/**
 * Tool names a core bullet may name. The guard rule is checked mechanically, so
 * a run that lacks one of them reads `whenExposed`'s conditional and never an
 * order to call it.
 */
const TOOL_NAMES = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'mkdir',
  'move',
  'shell',
  'grep',
  'glob',
  'list',
  'tree',
  'stat',
  'subagent',
  'reboot',
  'plan.write',
  'task.update',
  'skill.load',
  'image.read',
  'background.start',
  'background.output',
  'browser.use',
  'lsp.diagnostics',
]

const snapshot = readFileSync(new URL('./__snapshots__/default.txt', import.meta.url), 'utf8')

describe('DEFAULT_SECTIONS', () => {
  test('is core identity plus the approved headings, all required', () => {
    expect(DEFAULT_SECTIONS).toHaveLength(14)
    expect(DEFAULT_SECTIONS.every((entry) => entry.slot === 'core' && entry.required)).toBe(true)
    expect(DEFAULT_SECTIONS.map((entry) => entry.id)).toEqual([
      'core.identity',
      'core.language',
      'core.success',
      'core.non_negotiables',
      'core.graph',
      'core.current_facts',
      'core.autonomy',
      'core.plan',
      'core.loop',
      'core.editing',
      'core.failure',
      'core.memory',
      'core.communication',
      'core.output',
    ])
    expect(DEFAULT_SECTIONS.map((entry) => entry.priority)).toEqual([
      0, 5, 10, 20, 30, 35, 40, 45, 50, 60, 70, 80, 90, 100,
    ])
  })

  test('puts the plan section at 45, between autonomy and loop', () => {
    // 45 is the one number in this list that is not a multiple of ten: the plan
    // constrains `core.loop`'s step 3, so it has to sit immediately before it.
    const plan = DEFAULT_SECTIONS.find((entry) => entry.id === 'core.plan')
    expect(plan?.priority).toBe(45)
    expect(plan?.slot).toBe('core')
    expect(plan?.required).toBe(true)
    const ids = DEFAULT_SECTIONS.map((entry) => entry.id)
    expect(ids[ids.indexOf('core.plan') - 1]).toBe('core.autonomy')
    expect(ids[ids.indexOf('core.plan') + 1]).toBe('core.loop')
  })

  test('renders the core headings in order', () => {
    const { text } = buildPrompt({ role: 'coder' })
    expect(text.startsWith('You are z1')).toBe(true)

    const positions = CORE_HEADINGS.map((heading) => text.indexOf(heading))
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

  test('does not describe the machinery or recite permissions', () => {
    const { text } = buildPrompt({ role: 'coder' })
    expect(text).not.toContain('one node in a typed graph')
    expect(text).not.toContain('Graph contract')
    expect(text).not.toContain('Non-negotiables')
    expect(text).toContain('In user-facing prose, do not describe z1 internals')
    expect(text).toContain('machine-consumed output')
    expect(text).toContain('Do not list what you refuse to do')
    expect(text).toContain('Do not introduce yourself with a role description')
    expect(text).toContain("Reply in the user's language")
  })

  test('leaves no unresolved placeholder for the default vars', () => {
    const { text } = buildPrompt({ role: 'coder' })
    expect(text).not.toMatch(/\{\{\s*[A-Za-z0-9_$.-]+\s*\}\}/)
  })

  test('substitutes placeholders in appended sections from vars', () => {
    const extra = section('context.env', 'context', 0, 'policy: {{policy}}, port: {{port}}')
    const { text } = buildPrompt({ vars: { policy: 'ask', port: 'out' }, sections: [extra] })
    expect(text).toContain('policy: ask, port: out')
  })
})

describe('core.editing', () => {
  const body = DEFAULT_SECTIONS.find((entry) => entry.id === 'core.editing')?.body ?? ''
  const bullets = body.split('\n').filter((line) => line.startsWith('- '))

  test('names a tool only inside the bullet conditional on it', () => {
    // The planner and the reviewer role have no write tool, and a subagent's
    // prompt is this core plus a short tool list: an editing bullet that names
    // a tool unconditionally orders a call the run cannot make.
    expect(bullets.length).toBeGreaterThan(0)
    for (const bullet of bullets) {
      for (const tool of TOOL_NAMES) {
        if (!bullet.includes(`\`${tool}\``)) continue
        expect(bullet).toContain(`If \`${tool}\` is among the tools this run exposes`)
      }
    }
  })

  test('the checkpoint bullet names no tool, so a read-only run reads no call it cannot make', () => {
    const bullet = bullets.find((line) => line.includes('checkpointed')) ?? ''
    expect(bullet).not.toBe('')
    expect(bullet).toContain('`z1 rewind`')
    expect(bullet).toContain('cannot be restored')
    for (const tool of ['read', 'write', 'edit', 'apply_patch', 'mkdir', 'move', 'shell']) {
      expect(bullet).not.toContain(`\`${tool}\``)
    }
  })
})

describe('ROLE_SECTIONS', () => {
  test.each(ROLES)('%s is a role section at priority 0', (role) => {
    const delta = ROLE_SECTIONS[role]
    expect(delta.id).toBe(`role.${role}`)
    expect(delta.slot).toBe('role')
    expect(delta.priority).toBe(0)
    expect(delta.body.trim().length).toBeGreaterThan(0)
  })

  test.each(ROLES)('buildPrompt places the %s delta after the core', (role) => {
    const result = buildPrompt({ role })
    const index = result.sections.findIndex((entry) => entry.id === `role.${role}`)
    const lastCore = result.sections.map((entry) => entry.slot).lastIndexOf('core')

    expect(index).toBeGreaterThan(lastCore)
    expect(result.sections.filter((entry) => entry.slot === 'role')).toHaveLength(1)
  })

  test('planner is a JSON plan with status and nodeType, no edits', () => {
    const body = ROLE_SECTIONS.planner.body
    expect(body).toContain('nodeType')
    expect(body).toContain('status')
    expect(body).toContain('no write tools')
  })

  test('reviewer reports a verdict and proposes no fixes', () => {
    const body = ROLE_SECTIONS.reviewer.body
    expect(body).toContain('verdict')
    expect(body).toContain('evidence')
    expect(body.toLowerCase()).not.toContain('patch')
  })

  test('role deltas stay short, with a two-line coder note', () => {
    const words = (entry: PromptSection): number => entry.body.trim().split(/\s+/).length
    for (const role of ROLES.filter((name) => name !== 'coder')) {
      expect(words(ROLE_SECTIONS[role])).toBeGreaterThanOrEqual(150)
      expect(words(ROLE_SECTIONS[role])).toBeLessThanOrEqual(250)
    }
    expect(words(ROLE_SECTIONS.coder)).toBeLessThanOrEqual(30)
  })
})

describe('buildPrompt', () => {
  test('defaults to the coder role', () => {
    const result = buildPrompt()
    expect(result.sections.some((entry) => entry.id === 'role.coder')).toBe(true)
  })

  test('appends extra sections and resolves id collisions by prompt order', () => {
    const extra = section('task.current', 'task', 0, 'Implement T32')
    // Reusing a core id at a lower priority deliberately replaces the default.
    const override = section('core.success', 'core', 0, 'overridden')
    const result = buildPrompt({ role: 'planner', sections: [extra, override] })

    expect(result.sections.some((entry) => entry.id === 'task.current')).toBe(true)
    expect(result.text).toContain('Implement T32')
    expect(result.text).toContain('overridden')
    expect(result.text).not.toContain('Success means the requested outcome')
    expect(result.sections.filter((entry) => entry.id === 'core.success')).toHaveLength(1)
  })

  test('drops an appended duplicate that sorts after the default', () => {
    const duplicate = section('core.success', 'core', 10, 'duplicate body')
    const result = buildPrompt({ sections: [duplicate] })

    expect(result.text).not.toContain('duplicate body')
    expect(result.text).toContain('Success means the requested outcome')
  })

  test('current facts require a web lookup and a source, not memory', () => {
    const { text } = buildPrompt({ role: 'coder' })
    expect(text).toContain('## Current facts')
    expect(text).toContain('do not answer these from memory')
    expect(text).toContain('Use `web.search` first')
    expect(text).toContain('Never invent facts')
  })

  test('is deterministic and reports a stable version', () => {
    const one = buildPrompt({ role: 'reviewer' })
    const two = buildPrompt({ role: 'reviewer' })
    expect(one.hash).toBe(two.hash)
    expect(one.text).toBe(two.text)
    expect(PROMPT_VERSION).toBe('17')
  })

  test('matches the committed default snapshot', () => {
    expect(buildPrompt().text).toBe(snapshot)
  })
})
