/**
 * `mutations` at the `tool.create` boundary (§A.3).
 *
 * A proposal is one new directory per call, and z2q names it
 * `<workspace>/.z2q/proposals/<name>-<attempts>-<clock>` — the attempt count and
 * the timestamp are decided inside the sdk, so the proposal root is the only path
 * the arguments can name. The declaration says exactly that: `mkdir` on the root,
 * declared absolute so a checkpoint store working in another directory refuses
 * the path instead of filing the same relative name in the wrong tree.
 *
 * Every other name is the inner service's, forwarded entry for entry. `tool.create`
 * is `inner`'s own tool, so the two halves cannot be confused by a name either —
 * and the layer must answer both, because a decorator that answers nothing is
 * skipped by the checkpoint decorator altogether.
 *
 * @module tests/mutations
 */

import { resolve } from 'node:path'

import type { Json, ToolSchema } from '@z1/node'
import type { ToolMutation, ToolService } from '@z1/runtime'
import { expect, test } from 'vitest'

import { TOOL_CREATE_NAME, createToolCreatorService } from '../src/index.ts'
import { fakeInner } from './fakes.ts'

const WORKSPACE = resolve('/work/tool-creator-mutations')

/** A declaration with one plain entry and one move, so a dropped field shows. */
const INNER_DECLARED: readonly ToolMutation[] = [
  { path: 'src/a.ts', op: 'write' },
  { path: 'src/b.ts', op: 'move', to: 'src/c.ts' },
]

interface AskingInner extends ToolService {
  readonly asked: Array<{ name: string; args: Json }>
}

/** An inner service that declares an answer and records every question. */
function askingInner(names: readonly string[] = ['read']): AskingInner {
  const asked: Array<{ name: string; args: Json }> = []
  const schemas: readonly ToolSchema[] = names.map((name) => ({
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

/** The declaration, or a failure that says this layer cannot answer at all. */
async function declared(
  tools: ToolService,
  name: string,
  args: Json,
): Promise<readonly ToolMutation[]> {
  if (tools.mutations === undefined) throw new Error('the service declares no mutations')
  return await tools.mutations(name, args)
}

test("another tool's declaration arrives with every entry and field intact", async () => {
  const inner = askingInner()
  const tools = createToolCreatorService({ inner, workspace: WORKSPACE })
  const args = { path: 'src/a.ts', content: 'x' }

  expect(await declared(tools, 'read', args)).toEqual(INNER_DECLARED)
  // The inner service is asked the question the call will ask it: a rewritten
  // argument list would give a declaration about a call that never happens.
  expect(inner.asked).toEqual([{ name: 'read', args }])
})

test('`tool.create` declares the proposal root it creates, and asks nobody', async () => {
  const inner = askingInner()
  const tools = createToolCreatorService({ inner, workspace: WORKSPACE })

  expect(await declared(tools, TOOL_CREATE_NAME, { name: 'tool.find-todos', purpose: 'Find TODOs' })).toEqual([
    { path: resolve(WORKSPACE, '.z2q', 'proposals'), op: 'mkdir' },
  ])
  // The declaration is decided from the workspace and the request's shape alone:
  // the name, the attempt count and the clock decide the directory inside it, and
  // none of them is knowable before the sdk runs.
  expect(await declared(tools, TOOL_CREATE_NAME, null)).toEqual([
    { path: resolve(WORKSPACE, '.z2q', 'proposals'), op: 'mkdir' },
  ])
  expect(inner.asked).toEqual([])
})

test('an inner service that cannot declare leaves the other names undeclared', async () => {
  const tools = createToolCreatorService({ inner: fakeInner(['read']), workspace: WORKSPACE })

  expect(await declared(tools, 'read', { path: 'a' })).toEqual([])
  expect(await declared(tools, TOOL_CREATE_NAME, { name: 'tool.find-todos', purpose: 'Find TODOs' })).toEqual([
    { path: resolve(WORKSPACE, '.z2q', 'proposals'), op: 'mkdir' },
  ])
})
