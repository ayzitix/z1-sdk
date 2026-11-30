import { describe, expect, test } from 'vitest'
import { buildPrompt, DEFAULT_SECTIONS, ROLE_SECTIONS } from '../src/index.ts'

/**
 * The plan section, byte for byte — read from the section the prompt ships.
 *
 * The snapshot covers the whole prompt, which is the right regression for the
 * whole prompt and the wrong one for a single section: a reworded bullet shows
 * up there as a line inside a 9 KB diff. These six bullets are the contract
 * between the prompt and the four plan tools, so each one is pinned verbatim
 * and a change to any of them is a deliberate, one-line diff here.
 *
 * Every assertion below reads `planSection.body` or the rendered prompt — never
 * a constant this file owns. A check that only compared its own literals would
 * still pass with the conditional deleted from `defaults.ts`, which is exactly
 * the regression it exists to catch.
 */
const PLAN_BULLETS = [
  '- If `plan.write` is among the tools this run exposes, create a plan before you change anything when the work needs more than three steps or any step can fail. Otherwise skip it: never write a one-step plan.',
  '- One task per step that ends in a check you can run, and name the files in `note`.',
  '- If `task.update` is among the tools this run exposes, call it the moment a task starts, finishes or turns out impossible. One call per change; never send the list again.',
  '- If `plan.write` is among the tools this run exposes, put a real ordering in `dependsOn` instead of working out of order.',
  '- When the code contradicts the plan, fix the plan in the same step and say what changed.',
  '- Never restate the plan in prose: no numbered list in your reply, no "next I will". The plan is where the steps live.',
]

/** The trigger both sections must quote: one rule, stated twice, word for word. */
const TRIGGER = 'when the work needs more than three steps or any step can fail'

const sectionBody = (id: string): string => DEFAULT_SECTIONS.find((entry) => entry.id === id)?.body ?? ''

const planBody = sectionBody('core.plan')
const loopBody = sectionBody('core.loop')

const bulletsOf = (text: string): readonly string[] =>
  text.split('\n').filter((line) => line.startsWith('- '))

/** Tool names a line names, as `` `scope.name` ``. */
const toolsIn = (text: string): readonly string[] =>
  [...text.matchAll(/`([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)`/g)].map((match) => match[1] ?? '')

/**
 * The phrase a section uses to say when a plan is written: from `when the work
 * needs` to the next comma or full stop. Comparing the two sections' phrases is
 * what catches them drifting apart again.
 */
const triggerOf = (text: string): string => /when the work needs [^.,]+/.exec(text)?.[0] ?? ''

const planSection = DEFAULT_SECTIONS.find((entry) => entry.id === 'core.plan')

describe('core.plan', () => {
  test('is the heading plus the six bullets, verbatim', () => {
    expect(planSection?.body).toBe(['## Plan', ...PLAN_BULLETS].join('\n'))
  })

  test('renders in the default prompt, in order', () => {
    const { text } = buildPrompt({ role: 'coder' })
    expect(text).toContain('## Plan\n')

    const positions = PLAN_BULLETS.map((bullet) => text.indexOf(bullet))
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

  test('opens conditionally, so a run without the tool is not told to call it', () => {
    // The same reason `core.current_facts` and the `subagent` bullet name their
    // tool conditionally: a planner or a tool-less run must not be instructed
    // to call something it does not have. This asserts the shipped body, so
    // deleting the conditional from `defaults.ts` fails here.
    expect(planBody).toContain('If `plan.write` is among the tools this run exposes')
    expect(planBody).toContain('Otherwise skip it')
  })

  test('names a tool only in a bullet conditional on that tool', () => {
    const naming = bulletsOf(planBody).filter((bullet) => toolsIn(bullet).length > 0)

    // Both write tools the section talks about are named, and both are guarded.
    expect(naming.flatMap(toolsIn)).toEqual(expect.arrayContaining(['plan.write', 'task.update']))
    for (const bullet of naming) {
      for (const tool of toolsIn(bullet)) {
        expect(bullet).toContain(`If \`${tool}\` is among the tools this run exposes`)
      }
    }
  })

  test('does not contradict the planner role, which has no write tools', () => {
    // The role says it cannot write; the section is allowed to name a write
    // tool only behind its conditional, which is what the tests above prove.
    expect(ROLE_SECTIONS.planner.body).toContain('no write tools')
    expect(planBody).not.toMatch(/^- Call `task\.update`/m)
    expect(planBody).not.toMatch(/^- Create a plan/m)
  })

  test('puts the dependsOn bullet behind the same conditional', () => {
    // `dependsOn` is an argument of the plan tools, not a tool: a bullet that
    // orders an edge in a document the run cannot write is the same mistake as
    // ordering a call it cannot make.
    const bullet = bulletsOf(planBody).find((line) => line.includes('`dependsOn`')) ?? ''

    expect(bullet).not.toBe('')
    expect(bullet).toContain('If `plan.write` is among the tools this run exposes')
  })
})

describe('core.loop step 3', () => {
  const step = loopBody.split('\n').find((line) => line.startsWith('3. Plan:')) ?? ''

  test('asks for the task shape plan.write accepts, and for no field it lacks', () => {
    // `plan.write`'s task item is `additionalProperties: false` over exactly
    // `id`, `title`, `status`, `dependsOn`, `owner` and `note` (z1-tools
    // `index.js`), so a plan described in any other field is a schema error
    // rather than a plan. `risk` in particular has nowhere to go.
    const FIELDS = ['id', 'title', 'status', 'dependsOn', 'owner', 'note']
    expect(step).not.toBe('')

    const named = [...step.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1] ?? '')
      .filter((token) => token !== 'plan.write')

    expect(named.length).toBeGreaterThan(0)
    for (const field of named) expect(FIELDS).toContain(field)
    expect(step).not.toMatch(/\brisk\b/i)
  })

  test('keeps plan.write behind its conditional', () => {
    expect(step).toContain('`plan.write` when this run exposes it')
  })
})

describe('core.plan and core.loop share one trigger', () => {
  test('the plan section quotes it', () => {
    expect(planBody).toContain(TRIGGER)
    expect(triggerOf(planBody)).toBe(TRIGGER)
  })

  test("loop step 3 quotes the same phrase, so the two cannot disagree", () => {
    const step = loopBody.split('\n').find((line) => line.startsWith('3. Plan:')) ?? ''

    expect(step).not.toBe('')
    expect(step).toContain(TRIGGER)
    expect(triggerOf(step)).toBe(triggerOf(planBody))
  })

  test('the old, conflicting threshold is gone from both sections', () => {
    for (const body of [planBody, loopBody]) {
      expect(body).not.toContain('more than one file')
      expect(body).not.toContain('more than one plausible approach')
    }
  })
})
