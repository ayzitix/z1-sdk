import { describe, expect, test } from 'vitest'
import type { Json } from '@z1/node'
import type { NodeContext } from '@z1/node'

import { coreMessage, imageParts, llmChat } from '../src/index.ts'
import { dataEdge, flowEdge, graphNode, makeGraph, runBuiltins } from './helpers.ts'

const IMAGE = {
  kind: 'image',
  mime: 'image/png',
  digest: 'a'.repeat(64),
  bytes: 319_488,
  width: 1440,
  height: 900,
  name: 'shot.png',
}
const ROW = 'image · shot.png · image/png · 1440×900 · 312 KB'

/** A one-node graph: input → config, every output published. */
async function runNode(type: string, input: Json): Promise<Record<string, Json>> {
  const graph = makeGraph(
    'probe',
    [graphNode('input', 'z1.core.input'), graphNode('probe', type), graphNode('out', 'z1.core.output')],
    [
      dataEdge('d1', 'input', 'value', 'probe', 'value'),
      dataEdge('d2', 'probe', 'text', 'out', 'value'),
      flowEdge('f1', 'input', 'out', 'probe', 'in'),
      flowEdge('f2', 'probe', 'out', 'out', 'in'),
    ],
  )
  const fixture = await runBuiltins({ graph, input })
  return fixture.result.outputs
}

/** A node context with the ports a pure node reads and the config it was given. */
function contextFor(input: Json, config: unknown = {}): NodeContext {
  return {
    runId: 'run_1',
    nodeId: 'probe',
    path: 'probe',
    attempt: 1,
    input,
    config,
    signal: new AbortController().signal,
    log: () => undefined,
    emit: () => undefined,
    llm: {
      chat: async () => ({
        message: { role: 'assistant', content: 'unused' },
        toolCalls: [],
        stopReason: 'stop',
      }),
    },
    tools: {
      call: async () => null,
      list: async () => [],
    },
    fs: {
      read: async () => '',
      write: async () => undefined,
    },
    artifacts: {
      put: async () => '',
      get: async () => new Uint8Array(),
    },
    approval: { request: async () => 'allowed-once' },
    runSubgraph: async () => ({ outputs: {} }),
  }
}

describe('z1.image.parts', () => {
  test('splits an image.read result into its text and its one part', async () => {
    const result = await imageParts.execute(contextFor({ value: { image: IMAGE, text: ROW } }))
    expect(result['text']).toBe(ROW)
    expect(result['parts']).toEqual([IMAGE])
  })

  test('passes any other value through unchanged, with no parts', async () => {
    const asString = await imageParts.execute(contextFor({ value: 'plain tool output' }))
    expect(asString['text']).toBe('plain tool output')
    expect(asString['parts']).toEqual([])

    // An object that is not an image result keeps its identity: `z1.ctx.clip`
    // in front of this node must see exactly what it saw before.
    const object = { status: 'running', runId: 'bg_1' }
    const asObject = await imageParts.execute(contextFor({ value: object }))
    expect(asObject['text']).toEqual(object)
    expect(asObject['parts']).toEqual([])

    const nothing = await imageParts.execute(contextFor({}))
    expect(nothing['text']).toBeNull()
    expect(nothing['parts']).toEqual([])
  })
})

describe('z1.core.message', () => {
  test('carries parts beside an untouched content string', async () => {
    const result = await coreMessage.execute(
      contextFor({ content: 'why is this red?', parts: [IMAGE] }, { role: 'user' }),
    )
    const message = result['message'] as Record<string, Json>
    expect(message['role']).toBe('user')
    expect(message['content']).toBe('why is this red?')
    expect(message['parts']).toEqual([IMAGE])
  })

  test('omits parts for a text-only message, so no message grows a field', async () => {
    const result = await coreMessage.execute(contextFor({ content: 'hello' }, { role: 'user' }))
    const message = result['message'] as Record<string, Json>
    expect(message).toEqual({ role: 'user', content: 'hello' })
  })

  test('an image-only message keeps an empty content string', async () => {
    const result = await coreMessage.execute(
      contextFor({ content: '', parts: [IMAGE] }, { role: 'user' }),
    )
    const message = result['message'] as Record<string, Json>
    expect(message['content']).toBe('')
    expect(message['parts']).toEqual([IMAGE])
  })
})

describe('z1.llm.chat', () => {
  const messages = (extra: readonly unknown[]): Json =>
    [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'why is this red?', parts: [IMAGE] },
      ...extra,
    ] as unknown as Json

  test('forwards parts to the request and keeps the role rule', async () => {
    let seen: readonly unknown[] = []
    const ctx: NodeContext = {
      ...contextFor({}),
      llm: {
        chat: async (request) => {
          seen = request.messages
          return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], stopReason: 'stop' }
        },
      },
    }
    await llmChat.execute({
      ...ctx,
      input: { messages: messages([]) } as Json,
      config: { model: { provider: 'mock', model: 'mock-1' } },
    })
    expect(seen[1]).toMatchObject({ role: 'user', parts: [IMAGE] })
  })

  test('refuses an image on a system message, naming the index', async () => {
    await expect(
      llmChat.execute({
        ...contextFor({ messages: messages([]) }),
        input: {
          messages: [
            { role: 'system', content: 'sys', parts: [IMAGE] },
            { role: 'user', content: 'go' },
          ] as unknown as Json,
        },
        config: { model: { provider: 'mock', model: 'mock-1' } },
      }),
    ).rejects.toThrow('z1.llm.chat: a system message cannot carry images (index 0)')
  })

  test('refuses an image on an assistant message', async () => {
    await expect(
      llmChat.execute({
        ...contextFor({ messages: messages([]) }),
        input: {
          messages: [{ role: 'assistant', content: '', parts: [IMAGE] }] as unknown as Json,
        },
        config: { model: { provider: 'mock', model: 'mock-1' } },
      }),
    ).rejects.toThrow('z1.llm.chat: an assistant message cannot carry images (index 0)')
  })

  test('refuses a part that is not an image part instead of dropping it', async () => {
    await expect(
      llmChat.execute({
        ...contextFor({ messages: messages([]) }),
        input: {
          messages: [
            { role: 'user', content: '', parts: [{ kind: 'audio', digest: 'x' }] },
          ] as unknown as Json,
        },
        config: { model: { provider: 'mock', model: 'mock-1' } },
      }),
    ).rejects.toThrow(/z1\.llm\.chat: message part is not an image part \(index 0/)
  })
})
