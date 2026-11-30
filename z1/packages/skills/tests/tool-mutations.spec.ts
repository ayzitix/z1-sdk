/**
 * `mutations` at the `skill.load` boundary (§A.3).
 *
 * This layer answers one name itself and passes every other through, so both
 * halves are asserted here: the declaration of a tool below arrives unchanged,
 * and `skill.load` declares its own effect — no path, because loading a skill
 * reads a file from the skills root and writes nothing. That empty declaration is
 * not the same as a layer that cannot answer: the checkpoint decorator records
 * the difference and warns about the second one.
 *
 * @module tests/tool-mutations
 */

import type { Json, ToolSchema } from '@z1/node'
import type { ToolMutation, ToolService } from '@z1/runtime'
import { expect, test } from 'vitest'

import { withSkillTool, type SkillTool } from '../src/index.ts'

/** A declaration with one plain entry and one move, so a dropped field shows. */
const INNER_DECLARED: readonly ToolMutation[] = [
  { path: 'src/a.ts', op: 'write' },
  { path: 'lib/b.ts', op: 'move', to: 'lib/c.ts' },
]

interface AskingInner extends ToolService {
  readonly asked: Array<{ name: string; args: Json }>
}

/** An inner service that declares an answer and records every question. */
function askingInner(names: readonly string[]): AskingInner {
  const asked: Array<{ name: string; args: Json }> = []
  const schemas: ToolSchema[] = names.map((name) => ({
    name,
    description: `${name} tool`,
    parameters: { type: 'object' },
  }))
  return {
    asked,
    list: async () => schemas,
    call: async (name: string) => `inner ${name}`,
    mutations: async (name: string, args: Json) => {
      asked.push({ name, args })
      return INNER_DECLARED
    },
  }
}

/** The skill tool this file composes; its `call` never runs here. */
const SKILL_TOOL: SkillTool = {
  schema: { name: 'skill.load', description: 'loads a skill', parameters: { type: 'object' } },
  call: async () => 'body',
}

/** The declaration, or a failure that says this layer cannot answer at all. */
async function declared(
  tools: ToolService,
  name: string,
  args: Json,
): Promise<readonly ToolMutation[]> {
  if (tools.mutations === undefined) throw new Error('the service declares no mutations')
  return await tools.mutations(name, args)
}

test("a tool below `skill.load` keeps its own declaration, entry for entry", async () => {
  const inner = askingInner(['write'])
  const tools = await withSkillTool(inner, SKILL_TOOL)
  const args = { path: 'src/a.ts', content: 'x' }

  expect(await declared(tools, 'write', args)).toEqual(INNER_DECLARED)
  // The same name and the same arguments the call will carry: an answer to a
  // rewritten question is an answer about a different call.
  expect(inner.asked).toEqual([{ name: 'write', args }])
})

test('`skill.load` declares that it changes no path, and asks nobody', async () => {
  const inner = askingInner(['write'])
  const tools = await withSkillTool(inner, SKILL_TOOL)

  expect(await declared(tools, 'skill.load', { name: 'demo-skill' })).toEqual([])
  // A sibling file is still a read: the tool renders it into the result, which
  // is why the empty answer covers the `file` argument too.
  expect(await declared(tools, 'skill.load', { name: 'demo-skill', file: 'examples/usage.md' })).toEqual(
    [],
  )
  expect(inner.asked).toEqual([])
})

test('an inner service that cannot declare leaves the other names undeclared', async () => {
  const inner: ToolService = {
    list: async () => [],
    call: async () => 'inner',
  }
  const tools = await withSkillTool(inner, SKILL_TOOL)

  expect(await declared(tools, 'write', { path: 'src/a.ts' })).toEqual([])
  expect(await declared(tools, 'skill.load', { name: 'demo-skill' })).toEqual([])
})
