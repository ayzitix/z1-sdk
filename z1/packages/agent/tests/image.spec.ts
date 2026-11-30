import { describe, expect, test } from 'vitest'

import { validateGraphTree, type GraphDocument } from '@z1/graph'
import type { ChatMessage, ChatRequest, ImagePart } from '@z1/node'
import { createBuiltinRegistry } from '@z1/nodes'
import { createMockRuntimeServices, runGraph, type MockRuntimeServices } from '@z1/runtime'

import { buildAgentGraph } from '../src/index.ts'

const MODEL = { provider: 'river', model: 'gpt-4o' } as const

function part(name: string, bytes = 319_488): ImagePart {
  return {
    kind: 'image',
    mime: 'image/png',
    digest: 'a'.repeat(64),
    bytes,
    width: 1440,
    height: 900,
    name,
  }
}

/**
 * A mock whose model accepts images.
 *
 * `createMockRuntimeServices().llm` refuses a request with parts on purpose
 * (a mock that pretends to see is worse than one that says no), so a graph test
 * that must actually reach the provider replaces the model and keeps every
 * other service.
 */
function servicesAcceptingImages(): MockRuntimeServices & { requests: ChatRequest[] } {
  const base = createMockRuntimeServices()
  const requests: ChatRequest[] = []
  return Object.assign(base, {
    requests,
    llm: {
      chat: async (request: ChatRequest) => {
        requests.push(request)
        return {
          message: { role: 'assistant' as const, content: 'it is red' },
          toolCalls: [],
          stopReason: 'stop' as const,
        }
      },
    },
  })
}

async function run(options: Parameters<typeof buildAgentGraph>[0], input: string): Promise<{
  requests: ChatRequest[]
  services: ReturnType<typeof servicesAcceptingImages>
}> {
  const services = servicesAcceptingImages()
  await runGraph({
    graph: buildAgentGraph(options),
    registry: createBuiltinRegistry(),
    services,
    input,
  })
  return { requests: services.requests, services }
}

function userMessages(request: ChatRequest | undefined): ChatMessage[] {
  return (request?.messages ?? []).filter((message) => message.role === 'user')
}

describe('buildAgentGraph parts', () => {
  test("seeds this turn's user message with the caller's images", async () => {
    const { requests } = await run(
      { model: MODEL, parts: [part('shot.png')] },
      'why is this red?',
    )

    expect(requests).toHaveLength(1)
    const [user] = userMessages(requests[0])
    expect(user?.content).toBe('why is this red?')
    expect(user?.parts).toHaveLength(1)
    const carried = user?.parts?.[0] as ImagePart
    expect(carried.digest).toBe('a'.repeat(64))
    expect(carried.name).toBe('shot.png')
    expect(carried.width).toBe(1440)
    // Nothing else in the transcript grew a part: the system prompt has none,
    // and the assistant answer never does.
    for (const message of requests[0]?.messages ?? []) {
      if (message.role !== 'user') expect(message.parts).toBeUndefined()
    }
  })

  test('a turn with no images is byte-identical to a turn before this existed', async () => {
    const { requests } = await run({ model: MODEL }, 'plain question')
    for (const message of requests[0]?.messages ?? []) {
      expect(message.parts).toBeUndefined()
    }
  })

  test('the fifth image is refused before anything runs', () => {
    const five = [part('a.png'), part('b.png'), part('c.png'), part('d.png'), part('e.png')]
    expect(() => buildAgentGraph({ model: MODEL, parts: five })).toThrow(
      '5 images in one message, over the 4-image limit',
    )
  })

  test('images past the byte cap are refused too', () => {
    const heavy = [part('a.png', 3 * 1024 * 1024), part('b.png', 3 * 1024 * 1024), part('c.png', 3 * 1024 * 1024)]
    expect(() => buildAgentGraph({ model: MODEL, parts: heavy })).toThrow(
      /over the 8 MiB limit$/,
    )
  })

  test('history keeps the parts it was given, so a reopened session replays its images', async () => {
    const { requests } = await run(
      {
        model: MODEL,
        history: [
          { role: 'user', content: 'earlier', parts: [part('earlier.png')] },
          { role: 'assistant', content: 'noted' },
        ],
      },
      'and now?',
    )

    const users = userMessages(requests[0])
    expect(users).toHaveLength(2)
    expect(users[0]?.content).toBe('earlier')
    expect(users[0]?.parts).toHaveLength(1)
    // The new turn is still the last user message, and carries nothing by
    // default: a history image is not re-attached to the question.
    expect(users[1]?.content).toBe('and now?')
    expect(users[1]?.parts).toBeUndefined()
  })

  test('the tool map splits an image result into a part and a text row', () => {
    const graph = buildAgentGraph({ model: MODEL, parts: [part('shot.png')] })
    const loop = graph.nodes.find((node) => node.id === 'loop')
    const loopBody = (loop?.config as { body: GraphDocument }).body
    const toolMap = loopBody.nodes.find((node) => node.id === 'toolMap')
    const mapBody = (toolMap?.config as { body: GraphDocument }).body

    const byId = new Map(mapBody.nodes.map((node) => [node.id, node.type]))
    expect(byId.get('mapParts')).toBe('z1.image.parts')
    // The split is wired in the one order that works: the tool result feeds the
    // split, the split's text feeds the clip, and both reach the message.
    const edges = mapBody.edges.map(
      (edge) => `${edge.from.node}.${edge.from.port}->${edge.to.node}.${edge.to.port}`,
    )
    expect(edges).toContain('mapCall.result->mapParts.value')
    expect(edges).toContain('mapParts.text->mapClip.value')
    expect(edges).toContain('mapClip.value->mapMessage.content')
    expect(edges).toContain('mapParts.parts->mapMessage.parts')
    // And the nested body is a valid graph, which is what a missing wire costs.
    expect(validateGraphTree(mapBody, createBuiltinRegistry())).toEqual([])
  })

  test('a caller-supplied image never reaches a second turn of the same run', async () => {
    // Two model turns: the first asks for a tool, the second answers. The parts
    // belong to the seed, so exactly one message in the whole transcript has
    // them.
    const services = servicesAcceptingImages()
    let calls = 0
    const inner = services.llm.chat
    services.llm.chat = async (request) => {
      calls += 1
      if (calls === 1) {
        return {
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_1', name: 'stat', arguments: { path: 'shot.png' } }],
          },
          toolCalls: [{ id: 'call_1', name: 'stat', arguments: { path: 'shot.png' } }],
          stopReason: 'tool_calls',
        }
      }
      return await inner(request)
    }

    await runGraph({
      graph: buildAgentGraph({ model: MODEL, parts: [part('shot.png')] }),
      registry: createBuiltinRegistry(),
      services,
      input: 'what is this?',
    })

    const last = services.requests[services.requests.length - 1]
    const withParts = (last?.messages ?? []).filter((message) => (message.parts?.length ?? 0) > 0)
    expect(withParts).toHaveLength(1)
    expect(withParts[0]?.content).toBe('what is this?')
  })
})
