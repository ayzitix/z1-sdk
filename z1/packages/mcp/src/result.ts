/**
 * What a `tools/call` result becomes in a z1 tool result.
 *
 * The common case stays plain text, because that is what every other tool in
 * this project returns and what a model reads best: text blocks joined by a
 * newline. A server that answers only `structuredContent` is read as JSON —
 * which is what it is. Anything else (an image, an audio clip, an embedded
 * resource) is **not** inlined into a transcript: it goes to the run's
 * `ArtifactService`, is addressable by hash, and the tool result carries
 * `{ kind, mimeType, artifact, bytes }`.
 *
 * Every cap here is about the prompt, not the wire: 1 MiB of text (head + tail
 * around a marker), 32 attachments, 8 MiB per artifact. `z1.ctx.clip` then
 * bounds the whole thing again for the model and spills the full text to
 * `.z1/out/<runId>/<step>-<tool>.txt` — existing behaviour, not duplicated here.
 *
 * @module @z1/mcp/result
 */

import type { Json } from '@z1/node'
import type { ArtifactService } from '@z1/runtime'

import type { McpLog } from './log.ts'

/** The most text one result carries; head and tail share it. */
export const MAX_RESULT_TEXT_CHARS = 1_048_576

/** The most attachments one result carries. */
export const MAX_RESULT_ATTACHMENTS = 32

/** The most one artifact may be. */
export const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024

/** A resource's own text is inlined up to here; past it, it becomes an artifact. */
export const MAX_INLINE_RESOURCE_CHARS = 8_192

export interface McpResultContext {
  readonly server: string
  /** The server's own tool name, for the `unknown` marker. */
  readonly rawTool: string
  readonly publicName: string
  readonly artifacts: ArtifactService
  readonly log?: McpLog
  /** Called once per block type this server sends that has no mapping. */
  readonly warnUnknownType?: (type: string) => void
}

/**
 * Map one `tools/call` result.
 *
 * `isError` is **not** handled here: the caller decides whether a block set is a
 * failure (`E_TOOL`) or a value, and both go through this mapping.
 */
export async function mapToolResult(
  result: Record<string, Json>,
  context: McpResultContext,
): Promise<Json> {
  const content = Array.isArray(result['content']) ? result['content'] : []
  const textParts: string[] = []
  const attachments: Json[] = []
  let otherBlocks = 0
  let droppedAttachments = 0

  for (const entry of content) {
    const block = entry as Json
    if (!isRecord(block)) {
      otherBlocks += 1
      addAttachment(attachments, { kind: 'unknown', type: typeof block, bytes: 0 }, () => {
        droppedAttachments += 1
      })
      continue
    }
    const type = typeof block['type'] === 'string' ? block['type'] : 'unknown'
    if (type === 'text') {
      if (typeof block['text'] === 'string') textParts.push(block['text'])
      continue
    }
    otherBlocks += 1
    const attachment = await mapBlock(type, block, context)
    addAttachment(attachments, attachment, () => {
      droppedAttachments += 1
    })
  }

  const text = clipText(textParts.join('\n').trim())

  if (otherBlocks === 0) {
    if (textParts.length > 0) return text
    // No text at all: a server that returns only structured data is JSON.
    const structured = result['structuredContent']
    if (structured !== undefined) return JSON.stringify(structured)
    // `content: []` and nothing else is an empty result, not an error.
    return ''
  }

  const budget = attachments.slice(0, MAX_RESULT_ATTACHMENTS)
  if (droppedAttachments > 0) {
    budget.push({ kind: 'truncated', count: droppedAttachments })
  }
  return { text, attachments: budget }
}

/** One non-text block, as the tool result carries it. */
async function mapBlock(
  type: string,
  block: Record<string, Json>,
  context: McpResultContext,
): Promise<Json> {
  if (type === 'image' || type === 'audio') {
    const mimeType = typeof block['mimeType'] === 'string' ? block['mimeType'] : undefined
    return await artifactBlock(type, mimeType, decodeBase64(block['data']), context)
  }
  if (type === 'resource') {
    const resource = isRecord(block['resource']) ? block['resource'] : {}
    const uri = typeof resource['uri'] === 'string' ? resource['uri'] : ''
    const mimeType = typeof resource['mimeType'] === 'string' ? resource['mimeType'] : undefined
    const text = resource['text']
    if (typeof text === 'string' && text.length <= MAX_INLINE_RESOURCE_CHARS) {
      return {
        kind: 'resource',
        uri,
        ...(mimeType === undefined ? {} : { mimeType }),
        text,
      }
    }
    // Longer than the inline cap, or a blob: the bytes go to the artifact store.
    const bytes =
      typeof resource['blob'] === 'string'
        ? new Uint8Array(Buffer.from(resource['blob'], 'base64'))
        : new Uint8Array(Buffer.from(typeof text === 'string' ? text : '', 'utf8'))
    return await resourceArtifact(uri, mimeType, bytes, context)
  }

  context.warnUnknownType?.(type)
  context.log?.('warn', `mcp.${context.server}: no mapping for a "${type}" content block`)
  return { kind: 'unknown', type, bytes: lengthOf(block['data']) }
}

/** `{kind, mimeType, artifact, bytes}`, or a bounded `error` when it is too big. */
async function artifactBlock(
  kind: 'image' | 'audio',
  mimeType: string | undefined,
  bytes: Uint8Array,
  context: McpResultContext,
): Promise<Json> {
  if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
    return {
      kind,
      ...(mimeType === undefined ? {} : { mimeType }),
      error: `${kind} is ${String(bytes.byteLength)} bytes, over the ${String(MAX_ARTIFACT_BYTES)}-byte limit`,
    }
  }
  const artifact = await context.artifacts.put(bytes, mimeType ?? 'application/octet-stream')
  return {
    kind,
    ...(mimeType === undefined ? {} : { mimeType }),
    artifact,
    bytes: bytes.byteLength,
  }
}

/** A resource that was too long or arrived as a blob: bytes, then an artifact. */
async function resourceArtifact(
  uri: string,
  mimeType: string | undefined,
  bytes: Uint8Array,
  context: McpResultContext,
): Promise<Json> {
  if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
    return {
      kind: 'resource',
      uri,
      ...(mimeType === undefined ? {} : { mimeType }),
      error: `resource is ${String(bytes.byteLength)} bytes, over the ${String(MAX_ARTIFACT_BYTES)}-byte limit`,
    }
  }
  const artifact = await context.artifacts.put(bytes, mimeType ?? 'application/octet-stream')
  return {
    kind: 'resource',
    uri,
    ...(mimeType === undefined ? {} : { mimeType }),
    artifact,
    bytes: bytes.byteLength,
  }
}

/** Keep at most {@link MAX_RESULT_ATTACHMENTS}; count the rest for the caller. */
function addAttachment(attachments: Json[], attachment: Json, overflow: () => void): void {
  if (attachments.length >= MAX_RESULT_ATTACHMENTS) {
    overflow()
    return
  }
  attachments.push(attachment)
}

/**
 * Head 50 % + tail 50 %, with the marker `z1.ctx.clip` uses between them.
 *
 * The kept body is exactly {@link MAX_RESULT_TEXT_CHARS}; the marker is the
 * annotation on top of it, and it says how much of the original survived rather
 * than how much was lost, because that is the number a reader compares to the
 * result they expected.
 */
export function clipText(text: string): string {
  if (text.length <= MAX_RESULT_TEXT_CHARS) return text
  const total = text.length
  const half = Math.floor(MAX_RESULT_TEXT_CHARS / 2)
  const kept = half * 2
  const marker = `\n… [mcp: ${String(kept)} of ${String(total)} characters] …\n`
  const head = text.slice(0, half)
  const tail = text.slice(total - (MAX_RESULT_TEXT_CHARS - half))
  return `${head}${marker}${tail}`
}

/** Base64 → bytes; anything that is not a string decodes to nothing. */
function decodeBase64(value: Json | undefined): Uint8Array {
  if (typeof value !== 'string' || value === '') return new Uint8Array(0)
  return new Uint8Array(Buffer.from(value, 'base64'))
}

/** The decoded length of a block's payload, for the `unknown` marker. */
function lengthOf(value: Json | undefined): number {
  if (typeof value === 'string') return Buffer.from(value, 'base64').byteLength
  if (value === undefined || value === null) return 0
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function isRecord(value: unknown): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
