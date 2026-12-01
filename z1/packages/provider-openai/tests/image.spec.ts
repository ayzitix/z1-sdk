import { describe, expect, test } from 'vitest'

import { isVisionModel, type ChatMessage, type ChatRequest } from '@z1/node'
import type { ArtifactService } from '@z1/runtime'

import { createOpenAiLlmService, type OpenAiProviderOptions } from '../src/index.ts'

const MODEL = { provider: 'river', model: 'gpt-4o-mini' }

/** Bytes a real 1x1 PNG starts with; only the prefix matters to the wire. */
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

const DIGEST = 'a'.repeat(64)

function part(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    kind: 'image',
    mime: 'image/png',
    digest: DIGEST,
    bytes: 15,
    width: 1440,
    height: 900,
    name: 'shot.png',
    ...overrides,
  }
}

/** A store that answers one known digest. */
function store(overrides: Partial<ArtifactService> = {}): ArtifactService & { reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    put: async () => DIGEST,
    get:
      overrides.get ??
      (async (hash: string) => {
        reads.push(hash)
        if (hash !== DIGEST) throw new Error(`artifact not found: ${hash}`)
        return PNG_BYTES
      }),
  }
}

interface Captured {
  body: Record<string, unknown>
}

/** One service whose transport records the request and answers a plain turn. */
function service(
  options: Partial<OpenAiProviderOptions> = {},
  captured: Captured[] = [],
): ReturnType<typeof createOpenAiLlmService> {
  return createOpenAiLlmService({
    baseURL: 'https://example.invalid/v1',
    apiKey: 'test-key',
    fetch: async (_url, init) => {
      captured.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
    ...options,
  })
}

function request(messages: readonly ChatMessage[]): ChatRequest {
  return { model: MODEL, messages }
}

function wireMessages(captured: Captured[]): Record<string, unknown>[] {
  const body = captured[0]?.body
  const messages = body?.['messages']
  if (!Array.isArray(messages)) throw new Error('no messages on the wire')
  return messages as Record<string, unknown>[]
}

describe('a user message with images', () => {
  test('sends text first, then one image_url per part, as a data URL', async () => {
    const captured: Captured[] = []
    await service({ artifacts: store() }, captured).chat(
      request([
        {
          role: 'user',
          content: 'why is this red?',
          parts: [part() as never],
        },
      ]),
    )

    const [message] = wireMessages(captured)
    expect(message?.['role']).toBe('user')
    expect(message?.['content']).toEqual([
      { type: 'text', text: 'why is this red?' },
      {
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}` },
      },
    ])
  })

  test('emits no text part when the content is empty', async () => {
    const captured: Captured[] = []
    await service({ artifacts: store() }, captured).chat(
      request([{ role: 'user', content: '', parts: [part() as never] }]),
    )

    const [message] = wireMessages(captured)
    const content = message?.['content']
    expect(Array.isArray(content)).toBe(true)
    expect((content as unknown[]).length).toBe(1)
    expect((content as { type: string }[])[0]?.type).toBe('image_url')
  })

  test('sends images to River DeepSeek V4.1 Flash with the default model list', async () => {
    const captured: Captured[] = []
    const llm = service({ artifacts: store() }, captured)
    await llm.chat({
      model: { provider: 'river', model: 'deepseek-ai/DeepSeek-V4.1-Flash' },
      messages: [{ role: 'user', content: '', parts: [part() as never] }],
    })
    expect(captured[0]?.body['model']).toBe('deepseek-ai/DeepSeek-V4.1-Flash')
    expect(wireMessages(captured)[0]?.['content']).toEqual([
      { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}` } },
    ])
  })

  test('keeps a text-only message a plain string, so every old body is unchanged', async () => {
    const captured: Captured[] = []
    await service({ artifacts: store() }, captured).chat(
      request([{ role: 'user', content: 'plain' }]),
    )
    expect(wireMessages(captured)[0]?.['content']).toBe('plain')
  })

  test('sends the parts of several images in order', async () => {
    const captured: Captured[] = []
    await service({ artifacts: store() }, captured).chat(
      request([
        {
          role: 'user',
          content: 'compare',
          parts: [
            part({ name: 'a.png', digest: DIGEST }) as never,
            part({ name: 'b.png', mime: 'image/jpeg', digest: DIGEST }) as never,
          ],
        },
      ]),
    )
    const content = wireMessages(captured)[0]?.['content'] as { type: string; image_url?: { url: string } }[]
    expect(content.map((entry) => entry.type)).toEqual(['text', 'image_url', 'image_url'])
    expect(content[2]?.image_url?.url.startsWith('data:image/jpeg;base64,')).toBe(true)
  })
})

describe('a tool message with images is lifted', () => {
  const assistant = (callId: string, name = 'image.read'): ChatMessage => ({
    role: 'assistant',
    content: '',
    toolCalls: [{ id: callId, name, arguments: { path: 'shot.png' } }],
  })

  test('the tool message stays text-only and one user message carries the image', async () => {
    const captured: Captured[] = []
    await service({ artifacts: store() }, captured).chat(
      request([
        { role: 'user', content: 'look' },
        assistant('call_2'),
        {
          role: 'tool',
          content: 'image · shot.png · image/png · 1440×900 · 15 B',
          toolCallId: 'call_2',
          parts: [part() as never],
        },
      ]),
    )

    const messages = wireMessages(captured)
    const tool = messages.find((message) => message['role'] === 'tool')
    expect(tool?.['content']).toBe('image · shot.png · image/png · 1440×900 · 15 B')
    expect(JSON.stringify(tool)).not.toContain('image_url')

    const lifted = messages[messages.length - 1]
    expect(lifted?.['role']).toBe('user')
    const content = lifted?.['content'] as { type: string; text?: string }[]
    expect(content[0]?.type).toBe('text')
    expect(content[0]?.text).toBe(
      'Image returned by image.read (call_2): image · shot.png · image/png · 1440×900 · 15 B',
    )
    expect(content[1]?.type).toBe('image_url')
  })

  test('two consecutive tool results share one inserted message', async () => {
    const captured: Captured[] = []
    await service({ artifacts: store() }, captured).chat(
      request([
        { role: 'user', content: 'look' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'call_2', name: 'image.read', arguments: {} },
            { id: 'call_3', name: 'image.read', arguments: {} },
          ],
        },
        { role: 'tool', content: 'a', toolCallId: 'call_2', parts: [part({ name: 'a.png' }) as never] },
        { role: 'tool', content: 'b', toolCallId: 'call_3', parts: [part({ name: 'b.png' }) as never] },
      ]),
    )

    const roles = wireMessages(captured).map((message) => message['role'])
    // tool, tool, user — never tool, user, tool.
    expect(roles).toEqual(['user', 'assistant', 'tool', 'tool', 'user'])
    const lifted = wireMessages(captured)[4]
    const text = ((lifted?.['content'] as { text?: string }[])[0]?.text ?? '')
    expect(text.startsWith('Image returned by 2 tool calls (call_2, call_3): ')).toBe(true)
    expect(text).toContain('image · a.png')
    expect(text).toContain('image · b.png')
  })
})

describe('a model that is not declared vision-capable', () => {
  const refusal =
    'the model "river/deepseek-ai/DeepSeek-V3.2" is not declared vision-capable, so the 1 attached image was not sent. ' +
    'If the model does accept images, declare it with Z1_VISION_MODELS=river/deepseek-ai/DeepSeek-V3.2; ' +
    'otherwise switch with /model <provider/model>.'

  const textOnly: ChatRequest = {
    model: { provider: 'river', model: 'deepseek-ai/DeepSeek-V3.2' },
    messages: [{ role: 'user', content: 'why is this red?', parts: [part() as never] }],
  }

  test('is refused before fetch and before the store is read', async () => {
    const captured: Captured[] = []
    const artifacts = store()
    const llm = service({ artifacts }, captured)
    await expect(llm.chat(textOnly)).rejects.toThrow(refusal)
    expect(captured).toHaveLength(0)
    expect(artifacts.reads).toEqual([])
  })

  test('Z1_VISION_MODELS with that model makes the same request go through', async () => {
    const captured: Captured[] = []
    const llm = service(
      {
        artifacts: store(),
        isVisionModel: (provider, model) =>
          isVisionModel(provider, model, { Z1_VISION_MODELS: 'river/deepseek-ai/*' }),
      },
      captured,
    )
    const result = await llm.chat(textOnly)
    expect(result.message.content).toBe('ok')
    expect(captured).toHaveLength(1)
  })

  test('a directly built service refuses by default, without any environment', async () => {
    const captured: Captured[] = []
    const llm = service({ artifacts: store() }, captured)
    await expect(
      llm.chat({
        model: { provider: 'local', model: 'some-text-model' },
        messages: [{ role: 'user', content: '', parts: [part() as never] }],
      }),
    ).rejects.toThrow(/is not declared vision-capable/)
    expect(captured).toHaveLength(0)
  })
})

describe('the artifact store is the only place bytes can come from', () => {
  test('an unknown digest is a refusal, never an empty image', async () => {
    const captured: Captured[] = []
    const unknown = 'b'.repeat(64)
    const missing = `image ${unknown} is not in this run's artifact store; re-attach it with /image add`
    await expect(
      service({ artifacts: store() }, captured).chat(
        request([{ role: 'user', content: '', parts: [part({ digest: unknown }) as never] }]),
      ),
    ).rejects.toThrow(missing)
    expect(captured).toHaveLength(0)
  })

  test('a service with no store refuses instead of sending an empty image', async () => {
    const captured: Captured[] = []
    await expect(
      service({}, captured).chat(
        request([{ role: 'user', content: '', parts: [part() as never] }]),
      ),
    ).rejects.toThrow(/is not in this run's artifact store/)
    expect(captured).toHaveLength(0)
  })

  test('a system or assistant message with parts is refused', async () => {
    await expect(
      service({ artifacts: store() }).chat(
        request([
          { role: 'system', content: 'sys', parts: [part() as never] },
          { role: 'user', content: 'go' },
        ]),
      ),
    ).rejects.toThrow('openai-compatible request: a system message cannot carry images (index 0)')

    await expect(
      service({ artifacts: store() }).chat(
        request([{ role: 'assistant', content: 'me', parts: [part() as never] }]),
      ),
    ).rejects.toThrow('openai-compatible request: an assistant message cannot carry images (index 0)')
  })
})
