import {
  formatSize,
  isVisionModel,
  visionRefusal,
  type ChatDelta,
  type ChatMessage,
  type ChatRequest,
  type ChatResult,
  type ChatUsage,
  type ImagePart,
  type Json,
  type MessagePart,
  type ToolCall,
  type ToolSchema,
} from '@z1/node'
import type { ArtifactService, LlmService } from '@z1/runtime'
import {
  abortError,
  backoffMs,
  delay,
  isAbortError,
  isRetryableStatus,
  resolveRetryOptions,
  retryAfterMs,
  type ResolvedRetryOptions,
} from './retry.ts'
import { readSseData } from './sse.ts'
import type { OpenAiProviderOptions } from './types.ts'

/** Minimal shape of the OpenAI wire payload; only the fields we read are typed. */
interface WireFunctionCall {
  name?: string
  arguments?: string
}

interface WireToolCall {
  id?: string
  index?: number
  function?: WireFunctionCall
}

interface WireMessage {
  content?: string | null
  reasoning_content?: string | null
  reasoning?: string | null
  tool_calls?: WireToolCall[]
}

interface WireChoice {
  delta?: WireMessage
  message?: WireMessage
  finish_reason?: string | null
}

interface WireUsage {
  prompt_tokens?: number
  completion_tokens?: number
}

interface WireResponse {
  choices?: WireChoice[]
  /**
   * `null` is real: with `stream_options.include_usage` every chunk but the
   * closing one carries `"usage": null`, so an optional-only type would let a
   * null reach `toUsage` and crash on `prompt_tokens`.
   */
  usage?: WireUsage | null
}

interface WireRequestToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/**
 * One entry of an OpenAI-compatible `content` array.
 *
 * Only these two exist here: the protocol z1 speaks (`openai-completions`)
 * accepts inline image URLs and nothing else, and a provider that wants a file
 * id or a remote URL would receive data this process never checked.
 */
type WireContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

interface WireRequestMessage {
  role: ChatMessage['role']
  /**
   * A string whenever the message carries no image, so every text-only request
   * keeps the exact body (and therefore the exact hash) it had before parts
   * existed.
   */
  content: string | WireContentPart[]
  tool_calls?: WireRequestToolCall[]
  tool_call_id?: string
}

interface WireToolDefinition {
  type: 'function'
  function: { name: string; description?: string; parameters: Record<string, Json> }
}

interface ChatRequestBody {
  model: string
  messages: WireRequestMessage[]
  stream: boolean
  /**
   * Ask the server to close the stream with a usage chunk. Without it an
   * OpenAI-compatible server reports no token counts for a streamed turn, and
   * the caller falls back to estimating the transcript.
   */
  stream_options?: { include_usage: true }
  temperature?: number
  max_tokens?: number
  tools?: WireToolDefinition[]
}

interface ToolCallAccumulator {
  id: string
  name: string
  arguments: string
}

type ToolCallDelta = Extract<ChatDelta, { type: 'tool_call' }>

export class OpenAiLlmService implements LlmService {
  private readonly endpoint: string
  private readonly apiKey: string
  private readonly extraHeaders: Record<string, string> | undefined
  private readonly fetchImpl: typeof fetch
  private readonly retry: ResolvedRetryOptions
  private readonly signal: AbortSignal | undefined
  private readonly artifacts: ArtifactService | undefined
  private readonly vision: (provider: string, model: string) => boolean
  /**
   * Monotonic across every call this service makes, so a synthetic id can
   * never collide with one handed out for an earlier request (or turn).
   */
  private syntheticCalls = 0

  constructor(options: OpenAiProviderOptions) {
    this.endpoint = options.baseURL.replace(/\/+$/, '')
    this.apiKey = options.apiKey
    this.extraHeaders = options.headers
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.retry = resolveRetryOptions(options.retry)
    this.signal = options.signal
    this.artifacts = options.artifacts
    // A service built by hand still refuses a text-only model: the default is
    // the built-in table with no environment, which is the conservative answer.
    this.vision =
      options.isVisionModel ?? ((provider, model) => isVisionModel(provider, model, {}))
  }

  /**
   * Authenticated GET against the provider's own base URL.
   *
   * Only the path and query are caller-supplied: the host part comes from the
   * configured base URL, so a module cannot point the credential at another
   * host. The body is returned raw; the SDK deliberately does not parse a
   * provider's catalog shape.
   */
  async get(
    request: { provider: string; path: string; query?: Readonly<Record<string, string>> },
    signal?: AbortSignal,
  ): Promise<{ status: number; ok: boolean; body: string; truncated: boolean }> {
    const path = request.path
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
      throw new Error(`provider path must start with a single "/": ${String(path)}`)
    }
    // A lexical `..` check is not enough: `%2e%2e`, a backslash and a tab are
    // all normalised by the URL parser into a traversal, and the credentialed
    // request would then reach another path on the provider host. Refuse the
    // encodings and verify the resolved path is still under the base path.
    if (path.includes('%') || path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) {
      throw new Error(`provider path must not contain "%", "\\" or control characters: ${path}`)
    }
    if (path.split('/').includes('..')) {
      throw new Error(`provider path must not contain "..": ${path}`)
    }

    let suffix = path
    if (request.query !== undefined) {
      const query = new URLSearchParams()
      for (const [key, value] of Object.entries(request.query)) query.set(key, value)
      const encoded = query.toString()
      if (encoded.length > 0) suffix += `${suffix.includes('?') ? '&' : '?'}${encoded}`
    }

    // Metadata never follows a redirect: the host part is the boundary that
    // makes the injected credential safe, and `fetch` would leave it.
    const base = new URL(this.endpoint)
    const target = new URL(`${this.endpoint}${suffix}`)
    const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`
    if (target.origin !== base.origin || !target.pathname.startsWith(basePath)) {
      throw new Error(`provider path escapes the configured base URL: ${path}`)
    }

    const response = await this.request(suffix, {
      method: 'GET',
      headers: this.headers(),
      redirect: 'manual',
      ...(signal === undefined ? {} : { signal }),
    })
    const { text, truncated } = await readBodyCapped(response)
    return { status: response.status, ok: response.ok, body: text, truncated }
  }

  async chat(
    request: ChatRequest,
    onDelta?: (delta: ChatDelta) => void,
  ): Promise<ChatResult> {
    const stream = request.model.params?.['stream'] !== false
    // One resolution of the messages for both attempts: reading each image's
    // bytes twice on a retry would cost the picture a second time, and the two
    // bodies differ only in `stream_options`.
    const messages = await this.wireMessages(request)
    let response = await this.send(JSON.stringify(buildBody(request, stream, true, messages)))

    // Compatible servers predate `stream_options` and reject the unknown field
    // outright. Retry once without it rather than fail a turn that would work;
    // only 400/422 are treated as "body rejected", so an auth or rate-limit
    // answer still surfaces as itself.
    if (stream && (response.status === 400 || response.status === 422)) {
      await discardBody(response)
      response = await this.send(JSON.stringify(buildBody(request, stream, false, messages)))
    }

    if (!response.ok) {
      const detail = redact(await readErrorBody(response), this.apiKey)
      const status = `${response.status} ${response.statusText}`.trim()
      const message = detail.length > 0 ? `${status}: ${detail}` : status
      throw new Error(`openai-compatible request failed (${message})`)
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (!stream || contentType.includes('application/json')) {
      return this.readComplete(response)
    }
    if (response.body === null) {
      throw new Error('openai-compatible request returned an empty body')
    }

    const accumulator = new ChatAccumulator(onDelta, () => this.nextSyntheticCall())
    let finishReason: string | undefined
    let usage: ChatUsage | undefined
    // `[DONE]` is the provider's end marker and `finish_reason` is the model's;
    // a stream that carries neither was cut. Returning what arrived so far would
    // hand the caller a truncated answer that looks complete.
    let closed = false

    for await (const payload of readSseData(response.body)) {
      // Some servers pad the terminator (`data: [DONE] \t`); the padding is not
      // part of the payload, but everything else must still parse as JSON.
      if (payload.trimEnd() === '[DONE]') {
        closed = true
        break
      }
      if (payload.length === 0) continue
      const chunk = parseObject(payload)
      if (chunk === undefined) {
        throw new Error('openai-compatible stream sent an event that is not JSON')
      }
      if (chunk['error'] !== undefined) throw this.streamError(chunk['error'])
      const data = chunk as WireResponse
      const choice = data.choices?.[0]
      if (choice?.delta !== undefined) accumulator.apply(choice.delta)
      if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason
      const chunkUsage = toUsage(data.usage)
      if (chunkUsage !== undefined) usage = chunkUsage
    }

    if (!closed && finishReason === undefined) {
      throw new Error('openai-compatible stream ended before completion')
    }
    return accumulator.finish(finishReason, usage)
  }

  /** A privacy-safe message for an upstream `{ error: ... }` object. */
  private streamError(error: unknown): Error {
    return new Error(`openai-compatible stream error: ${redact(describeError(error), this.apiKey)}`)
  }

  private nextSyntheticCall(): number {
    this.syntheticCalls += 1
    return this.syntheticCalls
  }

  /**
   * The request's messages as this protocol can carry them.
   *
   * Four rules, in the order they matter:
   *
   * 1. A model that is not declared vision-capable is refused **here**, before
   *    a single byte is read from the store and before `fetch`. Sending and
   *    hoping is the silent drop this whole path exists to prevent.
   * 2. A `tool` message cannot carry an image: no OpenAI-compatible server
   *    accepts `image_url` on the `tool` role, and a transcript that does would
   *    be rejected on every later replay. Its parts are lifted into one
   *    following `user` message instead.
   * 3. That user message is inserted once per **run** of consecutive `tool`
   *    messages, never between two of them — providers require the tool
   *    messages of one assistant turn back to back, and a strict server rejects
   *    a `user` message wedged into that run.
   * 4. A `system` or `assistant` message carrying parts is refused: a provider
   *    never returns an image and a system prompt has no bytes, so such a
   *    transcript is a caller's bug and not something to send.
   */
  private async wireMessages(request: ChatRequest): Promise<WireRequestMessage[]> {
    const images = request.messages.reduce((total, message) => total + (message.parts?.length ?? 0), 0)
    if (images > 0 && !this.vision(request.model.provider, request.model.model)) {
      throw new Error(visionRefusal(request.model.provider, request.model.model, images))
    }

    const names = toolNamesById(request.messages)
    const wire: WireRequestMessage[] = []
    // Calls of the run being accumulated: their ids in order, and the parts
    // each contributed, so the flush can name the calls and the rows in the
    // order the model produced them.
    let run: LiftedCall[] = []

    for (const message of request.messages) {
      const parts = message.parts ?? []
      if (message.role === 'tool') {
        const callId = message.toolCallId ?? ''
        const call = run.find((entry) => entry.callId === callId)
        if (call === undefined) run.push({ callId, parts: [...parts] })
        else call.parts.push(...parts)
        const entry: WireRequestMessage = { role: 'tool', content: message.content }
        if (message.toolCallId !== undefined) entry.tool_call_id = message.toolCallId
        wire.push(entry)
        continue
      }

      if (run.length > 0) {
        const lifted = await this.liftedMessage(run, names)
        if (lifted !== undefined) wire.push(lifted)
        run = []
      }

      if (parts.length > 0 && (message.role === 'system' || message.role === 'assistant')) {
        throw new Error(
          `openai-compatible request: ${article(message.role)} message cannot carry images (index ${String(wire.length)})`,
        )
      }

      if (message.role === 'user') {
        wire.push(await this.userMessage(message, parts))
        continue
      }

      const entry: WireRequestMessage = { role: message.role, content: message.content }
      if (
        message.role === 'assistant' &&
        message.toolCalls !== undefined &&
        message.toolCalls.length > 0
      ) {
        entry.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        }))
      }
      wire.push(entry)
    }

    if (run.length > 0) {
      const lifted = await this.liftedMessage(run, names)
      if (lifted !== undefined) wire.push(lifted)
    }
    return wire
  }

  /** A `user` message: text first when there is any, then one image per part. */
  private async userMessage(
    message: ChatMessage,
    parts: readonly MessagePart[],
  ): Promise<WireRequestMessage> {
    if (parts.length === 0) return { role: 'user', content: message.content }
    const content: WireContentPart[] = []
    if (message.content !== '') content.push({ type: 'text', text: message.content })
    for (const part of parts) {
      if (part.kind !== 'image') continue
      content.push({ type: 'image_url', image_url: { url: await this.dataUrl(part) } })
    }
    return { role: 'user', content }
  }

  /**
   * The one `user` message that carries a run of tool-result images.
   *
   * The sentence is a function of the call ids, the tool names the transcript
   * itself declares and each part's own numbers, so a replayed transcript
   * produces byte-identical text (and the same `llmRequestHash`).
   */
  private async liftedMessage(
    run: readonly LiftedCall[],
    names: ReadonlyMap<string, string>,
  ): Promise<WireRequestMessage | undefined> {
    const rows: string[] = []
    const content: WireContentPart[] = []
    for (const call of run) {
      for (const part of call.parts) {
        if (part.kind !== 'image') continue
        rows.push(imageRow(part))
        content.push({ type: 'image_url', image_url: { url: await this.dataUrl(part) } })
      }
    }
    // A run of text-only tool results is the common case and must not grow a
    // message: nothing to lift, nothing inserted.
    if (rows.length === 0) return undefined
    const ids = run.map((call) => call.callId).join(', ')
    const subject =
      run.length === 1
        ? `${names.get(run[0]?.callId ?? '') ?? 'a tool call'} (${ids})`
        : `${String(run.length)} tool calls (${ids})`
    content.unshift({ type: 'text', text: `Image returned by ${subject}: ${rows.join('; ')}` })
    return { role: 'user', content }
  }

  /**
   * `data:` URL for one part, read from the run's artifact store.
   *
   * A digest the store cannot resolve is a hard failure, never an empty image:
   * a session reopened after its blobs were pruned has to say so, and the
   * console line tells the person what to do about it.
   */
  private async dataUrl(part: ImagePart): Promise<string> {
    let bytes: Uint8Array
    try {
      if (this.artifacts === undefined) throw new Error('no artifact store')
      bytes = await this.artifacts.get(part.digest)
    } catch {
      throw new Error(
        `image ${part.digest} is not in this run's artifact store; re-attach it with /image add`,
      )
    }
    return `data:${part.mime};base64,${Buffer.from(bytes).toString('base64')}`
  }

  /**
   * POSTs the body, retrying 429/5xx and network failures. Retries happen
   * before the response stream is read, so a retried attempt emits no deltas.
   */
  private send(body: string): Promise<Response> {
    return this.request('/chat/completions', initFor(this.headers(), body, this.signal))
  }

  /** One URL path, with the shared retry policy. */
  private async request(path: string, init: RequestInit): Promise<Response> {
    const url = `${this.endpoint}${path}`
    const caller = (init.signal ?? undefined) as AbortSignal | undefined
    // A caller abort must not be ignored just because the service has its own
    // signal: combine them instead of preferring one.
    const signal =
      this.signal !== undefined && caller !== undefined
        ? AbortSignal.any([this.signal, caller])
        : (this.signal ?? caller)
    for (let attempt = 1; ; attempt += 1) {
      if (isAborted(signal)) throw abortError()
      let response: Response
      try {
        response = await this.fetchImpl(url, init)
      } catch (error) {
        if (isAbortError(error) || isAborted(signal)) throw error
        if (attempt >= this.retry.attempts) throw error
        await delay(backoffMs(attempt, this.retry), signal)
        continue
      }

      if (response.ok || !isRetryableStatus(response.status)) return response
      if (attempt >= this.retry.attempts) return response
      const waitMs =
        retryAfterMs(response.headers.get('retry-after')) ?? backoffMs(attempt, this.retry)
      await discardBody(response)
      await delay(waitMs, signal)
    }
  }

  /** Non-streaming callers get one complete message; no deltas are emitted. */
  private async readComplete(response: Response): Promise<ChatResult> {
    const raw: unknown = await response.json()
    if (isRecord(raw) && raw['error'] !== undefined) throw this.streamError(raw['error'])
    const data = isRecord(raw) ? (raw as WireResponse) : {}
    const choice = data.choices?.[0]
    const accumulator = new ChatAccumulator(undefined, () => this.nextSyntheticCall())
    if (choice?.message !== undefined) accumulator.apply(choice.message)
    return accumulator.finish(choice?.finish_reason ?? undefined, toUsage(data.usage))
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      'content-type': 'application/json',
    }
    if (this.extraHeaders !== undefined) Object.assign(headers, this.extraHeaders)
    return headers
  }
}

export function createOpenAiLlmService(options: OpenAiProviderOptions): OpenAiLlmService {
  return new OpenAiLlmService(options)
}

class ChatAccumulator {
  private text = ''
  private readonly calls = new Map<number, ToolCallAccumulator>()
  private readonly onDelta: ((delta: ChatDelta) => void) | undefined
  private readonly nextCallSeq: () => number

  constructor(onDelta: ((delta: ChatDelta) => void) | undefined, nextCallSeq: () => number) {
    this.onDelta = onDelta
    this.nextCallSeq = nextCallSeq
  }

  /** Consumes a streaming delta, or a complete message from a JSON response. */
  apply(message: WireMessage): void {
    const content = message.content
    if (typeof content === 'string' && content.length > 0) {
      this.text += content
      this.emit({ type: 'text', text: content })
    }

    const reasoning = message.reasoning_content ?? message.reasoning
    if (typeof reasoning === 'string' && reasoning.length > 0) {
      this.emit({ type: 'reasoning', text: reasoning })
    }

    const calls = message.tool_calls
    if (calls === undefined) return
    calls.forEach((call, position) => {
      const index = typeof call.index === 'number' ? call.index : position
      let entry = this.calls.get(index)
      if (entry === undefined) {
        entry = { id: '', name: '', arguments: '' }
        this.calls.set(index, entry)
      }

      const delta: ToolCallDelta = { type: 'tool_call', index }
      const id = call.id
      if (typeof id === 'string' && id.length > 0) {
        entry.id = id
        delta.id = id
      }
      const name = call.function?.name
      if (typeof name === 'string' && name.length > 0) {
        entry.name = name
        delta.name = name
      }
      const argumentsDelta = call.function?.arguments
      if (typeof argumentsDelta === 'string' && argumentsDelta.length > 0) {
        entry.arguments += argumentsDelta
        delta.argumentsDelta = argumentsDelta
      }
      this.emit(delta)
    })
  }

  finish(reason: string | undefined, usage: ChatUsage | undefined): ChatResult {
    const toolCalls = this.toolCalls()
    const message: ChatMessage = { role: 'assistant', content: this.text }
    if (toolCalls.length > 0) message.toolCalls = toolCalls

    const result: ChatResult = {
      message,
      toolCalls,
      stopReason: mapStopReason(reason),
    }
    if (usage !== undefined) result.usage = usage
    return result
  }

  private toolCalls(): ToolCall[] {
    return [...this.calls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, entry]) => ({
        // The provider is not required to send an id, and a bare index would
        // repeat on the next call. The service counter makes it unique.
        id: entry.id.length > 0 ? entry.id : `call_${this.nextCallSeq()}_${index}`,
        name: entry.name,
        arguments: parseArguments(entry.arguments, entry.name, index),
      }))
  }

  private emit(delta: ChatDelta): void {
    this.onDelta?.(delta)
  }
}

function buildBody(
  request: ChatRequest,
  stream: boolean,
  includeUsage: boolean,
  messages: WireRequestMessage[],
): ChatRequestBody {
  const params = request.model.params ?? {}
  const body: ChatRequestBody = {
    model: request.model.model,
    messages,
    stream,
  }
  if (stream && includeUsage) body.stream_options = { include_usage: true }

  const temperature = request.temperature ?? numberParam(params['temperature'])
  if (temperature !== undefined) body.temperature = temperature

  const maxTokens = request.maxTokens ?? numberParam(params['max_tokens'])
  if (maxTokens !== undefined) body.max_tokens = maxTokens

  const tools = request.tools
  if (tools !== undefined && tools.length > 0) body.tools = tools.map(toWireTool)
  return body
}

/** `a system`, `an assistant`: the role is data, but the sentence still reads. */
function article(role: string): string {
  return /^[aeiou]/i.test(role) ? `an ${role}` : `a ${role}`
}

/** One assistant turn's tool call that contributed images to the lift. */
interface LiftedCall {
  callId: string
  parts: MessagePart[]
}

/**
 * `toolCallId` → tool name, from the assistant messages the transcript itself
 * carries.
 *
 * The lift has to name the tool a picture came from, and a `tool` message holds
 * only the call id. Reading the id back through the assistant message that
 * issued it keeps the sentence a function of the transcript rather than of a
 * content string that a tool is free to shape.
 */
function toolNamesById(messages: readonly ChatMessage[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) names.set(call.id, call.name)
  }
  return names
}

/**
 * The one row every surface prints for an image.
 *
 * Built from the part alone, so a transcript replayed tomorrow renders the same
 * string it rendered today, and so a lifted tool result carries the same
 * numbers the console row does. It duplicates `z1-tools`' row on purpose: the
 * wire must not depend on what a tool chose to print.
 */
function imageRow(part: ImagePart): string {
  const name = part.name === undefined || part.name === '' ? 'unnamed' : part.name
  return `image · ${name} · ${part.mime} · ${String(part.width)}×${String(part.height)} · ${formatSize(part.bytes)}`
}

function toWireTool(tool: ToolSchema): WireToolDefinition {
  const fn: WireToolDefinition['function'] = {
    name: tool.name,
    parameters: tool.parameters,
  }
  if (tool.description !== undefined) fn.description = tool.description
  return { type: 'function', function: fn }
}

function numberParam(value: Json | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function toUsage(usage: WireUsage | null | undefined): ChatUsage | undefined {
  if (usage === undefined || usage === null) return undefined
  const inputTokens = usage.prompt_tokens
  const outputTokens = usage.completion_tokens
  if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number') return undefined
  return { inputTokens, outputTokens }
}

function mapStopReason(reason: string | undefined): ChatResult['stopReason'] {
  switch (reason) {
    case 'tool_calls':
      return 'tool_calls'
    case 'length':
      return 'length'
    case 'stop':
      return 'stop'
    default:
      return 'error'
  }
}

/** Empty arguments mean "no arguments"; malformed ones must never run a tool. */
function parseArguments(raw: string, toolName: string, index: number): Json {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return {}
  try {
    const value: unknown = JSON.parse(trimmed)
    return isJson(value) ? value : {}
  } catch {
    const label = toolName.length > 0 ? `"${toolName}"` : `#${index}`
    throw new Error(
      `tool call ${label} returned malformed JSON arguments: ${truncate(
        trimmed,
        ARGUMENTS_SNIPPET,
      )}`,
    )
  }
}

function isJson(value: unknown): value is Json {
  if (value === null) return true
  switch (typeof value) {
    case 'boolean':
    case 'number':
    case 'string':
      return true
    case 'object':
      return Array.isArray(value)
        ? value.every((entry) => isJson(entry))
        : Object.values(value).every((entry) => isJson(entry))
    default:
      return false
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseObject(payload: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(payload)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** JSON arguments longer than this are cut in the error; the tool still fails. */
const ARGUMENTS_SNIPPET = 200

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/**
 * Renders an upstream `{ error: ... }` payload without assuming its shape:
 * providers disagree on whether it carries a message, a type, or a status.
 */
function describeError(error: unknown): string {
  if (typeof error === 'string') return error
  if (!isRecord(error)) return String(error)
  const parts: string[] = []
  const message = error['message']
  if (typeof message === 'string' && message.length > 0) parts.push(message)
  const type = error['type']
  if (typeof type === 'string' && type.length > 0) parts.push(`type=${type}`)
  const code = error['code']
  if (typeof code === 'string' || typeof code === 'number') parts.push(`code=${String(code)}`)
  const status = error['status']
  if (typeof status === 'number') parts.push(`status=${status}`)
  return parts.length > 0 ? parts.join(' ') : 'upstream reported an error'
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** `exactOptionalPropertyTypes` forbids passing an explicit `undefined` signal. */
function initFor(headers: Record<string, string>, body: string, signal: AbortSignal | undefined): RequestInit {
  const init: RequestInit = { method: 'POST', headers, body }
  if (signal !== undefined) init.signal = signal
  return init
}

/** Metadata bodies are small; anything larger is cut rather than buffered. */
const MAX_METADATA_BYTES = 2 * 1024 * 1024

/**
 * Read at most {@link MAX_METADATA_BYTES} of a body.
 *
 * Streaming rather than `response.text()`, so a provider that answers with a
 * multi-gigabyte page cannot be buffered in full before the cap applies.
 */
async function readBodyCapped(
  response: Response,
): Promise<{ text: string; truncated: boolean }> {
  if (response.body === null) return { text: '', truncated: false }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  let truncated = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      chunks.push(value)
      bytes += value.length
      if (bytes > MAX_METADATA_BYTES) {
        truncated = true
        break
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const buffer = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
  const kept = truncated ? buffer.subarray(0, MAX_METADATA_BYTES) : buffer
  return { text: kept.toString('utf8'), truncated }
}

/** Releases a response we are about to retry so the socket can be reused. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Already consumed or closed; the next attempt is unaffected.
  }
}

/** Keeps upstream error bodies short and never echoes the credential back. */
async function readErrorBody(response: Response): Promise<string> {
  let text = ''
  try {
    text = await response.text()
  } catch {
    return ''
  }
  return text.trim().slice(0, 500)
}

function redact(text: string, secret: string): string {
  return secret.length === 0 ? text : text.split(secret).join('[redacted]')
}
