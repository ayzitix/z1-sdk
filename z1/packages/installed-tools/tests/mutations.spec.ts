/**
 * `mutations` at the installed-tools boundary (§A.3, §C.6).
 *
 * This layer routes on the filesystem, not on the shape of the name, so its
 * declaration is asked the same question `call()` asks: is this name one of the
 * installed tools? For a name it owns, the answer is one `opaque` entry — the
 * bundle runs inside z2q's sandbox with the grants its `approval.json` recorded,
 * so the paths it writes are the bundle's business and a caller cannot be told
 * them in advance. For every other name the inner declaration is forwarded entry
 * for entry, because that is the service the call actually reaches.
 *
 * The fixture is what `installTool` lays out; nothing here builds a bundle or
 * loads z2q, and no installed tool is ever called.
 *
 * @module tests/mutations
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Json, ToolSchema } from '@z1/node'
import type { ToolMutation, ToolService } from '@z1/runtime'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { createInstalledToolService } from '../src/index.ts'
import { fakeInner, installFixture, recorder } from './fakes.ts'
import type { Fixture } from './fakes.ts'

let root: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'z1-installed-tools-mutations-'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

/** A declaration with one plain entry and one move, so a dropped field shows. */
const INNER_DECLARED: readonly ToolMutation[] = [
  { path: 'src/a.ts', op: 'write' },
  { path: 'src/b.ts', op: 'move', to: 'src/c.ts' },
]

interface AskingInner extends ToolService {
  readonly asked: Array<{ name: string; args: Json }>
}

/** An inner service that declares an answer and records every question. */
function askingInner(names: readonly string[] = ['write']): AskingInner {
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

interface Installed {
  readonly tools: ToolService
  readonly workspace: string
  readonly fixture: Fixture
}

/** A workspace with one installed tool beside the run's own service. */
async function workspaceWith(label: string, inner: ToolService): Promise<Installed> {
  const workspace = join(root, label)
  const fixture = await installFixture({ toolsDir: join(workspace, '.z2q', 'tools') })
  return {
    workspace,
    fixture,
    tools: createInstalledToolService({
      inner,
      workspace,
      sdkPath: join(workspace, 'no-sdk'),
      log: recorder().log,
    }),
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

test("a name no approval claims keeps the inner tool's declaration", async () => {
  const inner = askingInner()
  const { tools } = await workspaceWith('forward', inner)
  const args = { path: 'src/a.ts', content: 'x' }

  expect(await declared(tools, 'write', args)).toEqual(INNER_DECLARED)
  // The inner service is asked the question the call will ask it, so its answer
  // describes the call that reaches it rather than a neighbouring one.
  expect(inner.asked).toEqual([{ name: 'write', args }])
})

test('an installed tool declares itself opaque, never as a path it cannot know', async () => {
  const inner = askingInner()
  const { tools, fixture } = await workspaceWith('installed', inner)

  expect(await declared(tools, fixture.name, { query: 'x' })).toEqual([{ path: '', op: 'opaque' }])
  // The sandbox decides what a bundle writes, so `inner` is not asked at all:
  // its answer would describe a call the installed tool never makes.
  expect(inner.asked).toEqual([])
})

test('a name the run already advertises stays the inner tool, even when installed', async () => {
  const fixtureName = 'tool.fixture'
  const inner = askingInner([fixtureName])
  const { tools } = await workspaceWith('collision', inner)

  expect(await declared(tools, fixtureName, { query: 'x' })).toEqual(INNER_DECLARED)
  expect(inner.asked).toEqual([{ name: fixtureName, args: { query: 'x' } }])
})

test('an installed tool with no approval is inner', async () => {
  const toolsDir = join(root, 'unapproved', '.z2q', 'tools')
  await installFixture({ toolsDir, name: 'tool.unapproved' })
  const approval = join(toolsDir, 'tool.unapproved', '1.0.0', 'approval.json')
  await rm(approval, { force: true })

  const inner = askingInner()
  const tools = createInstalledToolService({
    inner,
    workspace: join(root, 'unapproved'),
    sdkPath: join(root, 'unapproved', 'no-sdk'),
    log: recorder().log,
  })

  expect(await declared(tools, 'tool.unapproved', {})).toEqual(INNER_DECLARED)
  expect(inner.asked).toEqual([{ name: 'tool.unapproved', args: {} }])
})

test('an inner service that cannot declare leaves the other names undeclared', async () => {
  const { tools, fixture } = await workspaceWith('no-inner', fakeInner(['echo']))

  expect(await declared(tools, 'echo', {})).toEqual([])
  expect(await declared(tools, fixture.name, {})).toEqual([{ path: '', op: 'opaque' }])
})
