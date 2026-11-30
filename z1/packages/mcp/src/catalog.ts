/**
 * Turning a server's `tools/list` into z1 tool schemas.
 *
 * Two things happen here and nowhere else. The **name** is composed by the host
 * — `mcp.<server>.<tool>`, where the tool segment is the server's own name
 * sanitised and capped — so nothing a server returns can add a segment, a dot or
 * a second prefix. The **schema** is passed through with four edits and nothing
 * else, because a schema the model cannot see is a tool it will misuse.
 *
 * Three limits exist because the catalog is prompt budget, not a wire format:
 * one tool's schema (32 KiB), one server's whole catalog (256 KiB), and the
 * public name itself (64 characters). A tool that does not fit is *skipped*,
 * recorded with the reason, and printed by `z1 mcp status` — a missing name is
 * never a mystery.
 *
 * @module @z1/mcp/catalog
 */

import { createHash } from 'node:crypto'

import type { Json, ToolSchema } from '@z1/node'

/** The most one tool's `inputSchema` may be, in canonical-JSON bytes. */
export const MAX_TOOL_SCHEMA_BYTES = 32_768

/** The most one server's schemas may be in total, in canonical-JSON bytes. */
export const MAX_SERVER_SCHEMA_BYTES = 262_144

/** The longest a public tool name may be. */
export const MAX_PUBLIC_TOOL_LENGTH = 64

/** `description` is prompt text; this is where it stops. */
export const MAX_DESCRIPTION_CHARS = 4_000

/** A title is folded into the description, so it has its own, smaller cap. */
export const MAX_TITLE_CHARS = 120

/** Every name this host produces matches this, by construction. */
export const PUBLIC_TOOL_NAME_PATTERN = /^mcp\.[a-z][a-z0-9_-]{0,31}\.[A-Za-z0-9_-]{1,64}$/

/** The hints a server may claim. Only two of them affect approval (§E.2). */
export interface McpAnnotations {
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
  readonly openWorldHint?: boolean
}

/** One registered tool. */
export interface McpToolEntry {
  /** The server's own name, as `tools/list` sent it. */
  readonly raw: string
  /** What the model sees: `mcp.<server>.<safe(raw)>`. */
  readonly publicName: string
  readonly schema: ToolSchema
  readonly annotations: McpAnnotations
  /** The server's title, kept for `status --probe`; also folded into the description. */
  readonly title?: string
}

/** One tool that was not registered, and why. */
export interface SkippedTool {
  readonly raw: string
  /** Empty when the entry carried no usable name at all. */
  readonly publicName: string
  readonly reason: string
  /** For a collision: the raw name that won the public name. */
  readonly winner?: string
}

/** A server's catalog, cached by the supervisor. */
export interface McpCatalog {
  readonly server: string
  readonly tools: readonly McpToolEntry[]
  readonly skipped: readonly SkippedTool[]
  /** The protocol version the connection negotiated. */
  readonly protocolVersion: string
  readonly serverInfo: { readonly name: string; readonly version: string }
  readonly fetchedAt: number
  readonly pages: number
  /** `catalog truncated at 10 pages`, `2 entries were not tools`, … */
  readonly notes: readonly string[]
}

export interface CatalogInput {
  readonly server: string
  readonly rawTools: readonly unknown[]
  readonly protocolVersion: string
  readonly serverInfo: { readonly name: string; readonly version: string }
  readonly pages?: number
  readonly notes?: readonly string[]
  readonly fetchedAt?: number
}

/**
 * Sanitise one server-side tool name into a name segment.
 *
 * Everything outside `[A-Za-z0-9_-]` becomes `_`, runs of `_` collapse to one,
 * leading and trailing `_` are stripped, the result is lower-cased, and a name
 * that ends up empty becomes `tool`.
 *
 * Lower-casing is what makes the collision rule meaningful: a server that lists
 * `read_file`, `read file` **and** `Read_File` has offered one name three times,
 * and the first in `tools/list` order wins. Case is the server's own spelling,
 * not something a model should have to reproduce exactly.
 */
export function safeToolSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
  return cleaned === '' ? 'tool' : cleaned
}

/** `mcp.<server>.<safe(raw)>`, capped at {@link MAX_PUBLIC_TOOL_LENGTH}. */
export function publicToolName(server: string, raw: string): string {
  const prefix = `mcp.${server}.`
  const segment = safeToolSegment(raw)
  if (prefix.length + segment.length <= MAX_PUBLIC_TOOL_LENGTH) return `${prefix}${segment}`
  // Room for at least 8 characters of the name plus `_` and 8 hex digits, so a
  // cut name is still readable: the hash is what makes it unique, not the text.
  const room = Math.max(8, MAX_PUBLIC_TOOL_LENGTH - prefix.length - 9)
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8)
  return `${prefix}${segment.slice(0, room)}_${hash}`
}

/**
 * The server's `inputSchema`, with four edits and nothing else.
 *
 * 1. not an object, or `null` → `{ "type": "object", "properties": {} }`;
 * 2. `type` missing or not `"object"` → set `"type": "object"`;
 * 3. `properties` present but not an object → replaced with `{}`;
 * 4. the top-level `$schema` key is dropped (a meta-annotation that adds ~60
 *    bytes per tool to every request and validates nothing).
 *
 * Nested keys are untouched: `$defs`, `$ref`, `anyOf`, `minimum`, `enum`,
 * `default` and `additionalProperties` all survive.
 */
export function normalizeInputSchema(raw: unknown): Record<string, Json> {
  if (!isRecord(raw)) return { type: 'object', properties: {} }
  const schema: Record<string, Json> = { ...(raw as Record<string, Json>) }
  if (schema['type'] !== 'object') schema['type'] = 'object'
  if (Object.hasOwn(schema, 'properties') && !isRecord(schema['properties'])) {
    schema['properties'] = {}
  }
  delete schema['$schema']
  return schema
}

/**
 * `ToolSchema` has three fields and `toWireTool` sends three fields, so a title
 * cannot travel as one: it is folded into `description`.
 *
 * - both: `"<title> — <description>"` (em dash, one line);
 * - title only: `"<title>"`;
 * - description only: `"<description>"`;
 * - neither: `"MCP tool \"<raw>\" on server \"<server>\""`, so a row is never blank.
 */
export function foldDescription(options: {
  server: string
  raw: string
  title: unknown
  description: unknown
}): string {
  const title = oneLineText(options.title, MAX_TITLE_CHARS)
  const description = text(options.description, MAX_DESCRIPTION_CHARS)
  if (title !== undefined && description !== undefined) return `${title} — ${description}`
  if (title !== undefined) return title
  if (description !== undefined) return description
  return `MCP tool "${options.raw}" on server "${options.server}"`
}

/** Build one server's catalog: names, schemas, budgets and collisions. */
export function buildCatalog(input: CatalogInput): McpCatalog {
  const tools: McpToolEntry[] = []
  const skipped: SkippedTool[] = []
  const notes = [...(input.notes ?? [])]
  const winners = new Map<string, string>()
  let totalBytes = 0
  let unnamed = 0

  for (const entry of input.rawTools) {
    if (!isRecord(entry) || typeof entry['name'] !== 'string' || entry['name'] === '') {
      unnamed += 1
      continue
    }
    const raw = entry['name']
    const publicName = publicToolName(input.server, raw)

    // Two raw names in one server can collapse to one public name. The first in
    // `tools/list` order wins; the rest are recorded so `status` can explain a
    // name the model never saw.
    const winner = winners.get(publicName)
    if (winner !== undefined) {
      skipped.push({
        raw,
        publicName,
        reason: `name collision with "${winner}"`,
        winner,
      })
      continue
    }

    const schema: ToolSchema = {
      name: publicName,
      description: foldDescription({
        server: input.server,
        raw,
        title: entry['title'],
        description: entry['description'],
      }),
      parameters: normalizeInputSchema(entry['inputSchema']),
    }

    const bytes = Buffer.byteLength(JSON.stringify(schema.parameters), 'utf8')
    if (bytes > MAX_TOOL_SCHEMA_BYTES) {
      skipped.push({
        raw,
        publicName,
        reason: `schema is ${String(bytes)} bytes (limit ${String(MAX_TOOL_SCHEMA_BYTES)})`,
      })
      continue
    }
    if (totalBytes + bytes > MAX_SERVER_SCHEMA_BYTES) {
      skipped.push({
        raw,
        publicName,
        reason:
          `schema budget: ${String(totalBytes + bytes)} bytes (limit ` +
          `${String(MAX_SERVER_SCHEMA_BYTES)} for server "${input.server}")`,
      })
      continue
    }
    totalBytes += bytes
    winners.set(publicName, raw)

    const title = oneLineText(entry['title'], MAX_TITLE_CHARS)
    tools.push({
      raw,
      publicName,
      schema,
      annotations: normalizeAnnotations(entry['annotations']),
      ...(title === undefined ? {} : { title }),
    })
  }

  if (unnamed > 0) {
    notes.push(`${String(unnamed)} tools/list ${unnamed === 1 ? 'entry was' : 'entries were'} not a tool`)
  }

  return {
    server: input.server,
    tools,
    skipped,
    protocolVersion: input.protocolVersion,
    serverInfo: input.serverInfo,
    fetchedAt: input.fetchedAt ?? Date.now(),
    pages: input.pages ?? 1,
    notes,
  }
}

/**
 * The nearest name in a catalog, for `E_UNKNOWN_TOOL`.
 *
 * Levenshtein distance ≤ 2 against the names the model could have meant, so a
 * one-letter typo becomes a self-correction instead of a dead end. Ties are
 * broken by list order, which is `tools/list` order — deterministic.
 */
export function closestToolName(
  tools: readonly McpToolEntry[],
  wanted: string,
  maximumDistance = 2,
): string | undefined {
  const wantedSegment = wanted.split('.').slice(2).join('.')
  let best: { name: string; distance: number } | undefined
  for (const tool of tools) {
    const segment = tool.publicName.split('.').slice(2).join('.')
    const distance = levenshtein(wantedSegment, segment)
    if (distance > maximumDistance) continue
    if (best === undefined || distance < best.distance) {
      best = { name: tool.publicName, distance }
    }
  }
  return best?.name
}

/** The hints a server claims, filtered to the four that exist. */
export function normalizeAnnotations(raw: unknown): McpAnnotations {
  if (!isRecord(raw)) return {}
  const annotations: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  } = {}
  for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
    const value = raw[key]
    if (typeof value === 'boolean') annotations[key] = value
  }
  return annotations
}

/** Levenshtein distance, two rows, no allocation per cell. */
export function levenshtein(left: string, right: string): number {
  if (left === right) return 0
  if (left.length === 0) return right.length
  if (right.length === 0) return left.length
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  let current = new Array<number>(right.length + 1)
  for (let i = 1; i <= left.length; i += 1) {
    current[0] = i
    for (let j = 1; j <= right.length; j += 1) {
      const substitution = (previous[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1)
      const deletion = (previous[j] ?? 0) + 1
      const insertion = (current[j - 1] ?? 0) + 1
      current[j] = Math.min(substitution, deletion, insertion)
    }
    const swap = previous
    previous = current
    current = swap
  }
  return previous[right.length] ?? 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A one-line string, capped with `…` when it has to be cut. */
function oneLineText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const line = value.replace(/\s+/g, ' ').trim()
  if (line === '') return undefined
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}

/** Prose, capped with `…`; newlines are kept because a server's list reads better. */
function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed
}
