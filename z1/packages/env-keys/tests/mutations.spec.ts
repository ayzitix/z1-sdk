/**
 * `mutations` at the `env.keys` boundary (§A.3).
 *
 * The checkpoint decorator sits above this layer and asks one question per call:
 * which paths will this change? A layer that answers nothing is passed over, so
 * the declaration has to survive the composition twice over — forwarded intact
 * for a name this tool does not own, and stated for the one name it does.
 *
 * Two facts are asserted for each half. A forwarded answer is the inner answer
 * *as it was*: same entries, same `to`, and the inner service asked with the same
 * name and arguments the call will use, because an answer to a different question
 * describes a different call. A declared answer is the file `set` and `unset`
 * really write, and nothing at all for the three actions that only read — an
 * entry for a `list` would check point a file the call never touches.
 *
 * @module tests/mutations
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import type { Json } from '@z1/node'
import type { ToolMutation, ToolService } from '@z1/runtime'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { ENV_KEYS_TOOL_NAME, createEnvKeysService } from '../src/index.ts'
import { fakeInner, removeDirectory, temporaryDirectory } from './helpers.ts'

let root: string

beforeAll(async () => {
  root = await temporaryDirectory('mutations')
})

afterAll(async () => {
  await removeDirectory(root)
})

/** A declaration with one plain entry and one move, so a dropped field shows. */
const INNER_DECLARED: readonly ToolMutation[] = [
  { path: 'src/a.ts', op: 'write' },
  { path: 'src/b.ts', op: 'move', to: 'src/c.ts' },
]

interface AskingInner extends ToolService {
  readonly asked: Array<{ name: string; args: Json }>
}

/** An inner service that declares the same answer and records every question. */
function askingInner(): AskingInner {
  const asked: Array<{ name: string; args: Json }> = []
  return {
    asked,
    list: async () => [],
    call: async () => 'inner',
    mutations: async (name: string, args: Json) => {
      asked.push({ name, args })
      return INNER_DECLARED
    },
  }
}

/** The decorator over its own directory, so two tests cannot share a `.env`. */
async function serviceOver(inner: ToolService, label: string): Promise<ToolService> {
  const workspace = join(root, label)
  await mkdir(workspace, { recursive: true })
  return createEnvKeysService({ inner, workspace })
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
  const tools = await serviceOver(inner, 'forward')
  const args = { path: 'src/a.ts', content: 'x' }

  expect(await declared(tools, 'write', args)).toEqual(INNER_DECLARED)
  // The question is the caller's, unchanged: the inner service has to answer for
  // the call this layer is about to pass on, not for a rewritten one.
  expect(inner.asked).toEqual([{ name: 'write', args }])
})

test('set and unset declare the .env write', async () => {
  const tools = await serviceOver(askingInner(), 'own')

  expect(await declared(tools, ENV_KEYS_TOOL_NAME, { action: 'set', name: 'A', value: 'v' })).toEqual([
    { path: '.env', op: 'write' },
  ])
  // `unset` rewrites the file whenever the name was there, so it is a write for
  // the same reason `set` is: the store has to hold the bytes it may replace.
  expect(await declared(tools, ENV_KEYS_TOOL_NAME, { action: 'unset', name: 'A' })).toEqual([
    { path: '.env', op: 'write' },
  ])
})

test('the three reading actions declare nothing, and ask nobody', async () => {
  const inner = askingInner()
  const tools = await serviceOver(inner, 'reads')

  for (const action of ['list', 'check', 'scan']) {
    expect(await declared(tools, ENV_KEYS_TOOL_NAME, { action })).toEqual([])
  }
  // A refused or missing action is not a write either: `call()` throws before the
  // file is opened, so a declaration here would checkpoint a call that never runs.
  expect(await declared(tools, ENV_KEYS_TOOL_NAME, { action: 'bogus' })).toEqual([])
  expect(await declared(tools, ENV_KEYS_TOOL_NAME, null)).toEqual([])
  expect(inner.asked).toEqual([])
})

test('an inner service that cannot declare leaves only this tool declared', async () => {
  const tools = await serviceOver(fakeInner(['read']), 'no-inner')

  expect(await declared(tools, 'read', { path: 'a' })).toEqual([])
  expect(await declared(tools, ENV_KEYS_TOOL_NAME, { action: 'set', name: 'A', value: 'v' })).toEqual([
    { path: '.env', op: 'write' },
  ])
})
