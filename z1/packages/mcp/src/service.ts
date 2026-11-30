/**
 * The `mcp.<server>.<tool>` decorator: routing, the approval broker and the
 * errors the model reads.
 *
 * Composed outermost in `beginRun`, so no module, installed tool, `env.keys` or
 * `tool.create` can answer a name shaped `mcp.<server>.<tool>` — which is also
 * why an MCP tool wins a collision with a non-MCP tool: that is only possible
 * for a name literally starting `mcp.`, and no shipped tool uses one (§C.6). A
 * name starting `mcp.` that does **not** parse that way is not MCP's: no
 * catalog can produce one, so `list()` keeps the inner row and `call()` hands
 * the name to `inner`.
 *
 * MCP failures are **thrown** from here. `z1.tool.call` catches a throw and the
 * model receives `{ "error": "<message>" }` as a tool result, so the run
 * continues, the graph does not unwind, and the step is not a node failure. The
 * message is the model's whole explanation, which is why every branch below
 * names the server, the tool and what to do next instead of returning a code.
 *
 * The call-site order is deliberate: the **catalog check** comes first (a name
 * that is not in it is refused without a prompt), the **approval** comes next
 * (a rejected call never reaches a child that could have started because of
 * it), and only then does a byte go to the server.
 *
 * @module @z1/mcp/service
 */

import { homedir } from 'node:os'

import type { ApprovalRequest, Json, ToolSchema } from '@z1/node'
import type { ApprovalService, ArtifactService, ToolMutation, ToolService } from '@z1/runtime'

import { closestToolName, type McpCatalog, type McpToolEntry } from './catalog.ts'
import { mcpUserConfigPath, type McpApproval, type McpConfig, type McpServerSpec } from './config.ts'
import { McpError } from './errors.ts'
import { silentMcpLog, type McpLog } from './log.ts'
import { sanitizeText } from './text.ts'

/** `mcp.<server>.<tool>`; the tool segment is what the host produced. */
export const MCP_TOOL_PREFIX = 'mcp.'

/** `preview.args` is a transcript line, not a payload. */
export const MAX_PREVIEW_ARGS_CHARS = 2_000

/** What the decorator needs from the supervisor. */
export interface McpToolSource {
  readonly config: McpConfig
  /** The catalog as the last `tools/list` left it; no spawn, no round trip. */
  cachedCatalog(server: string): McpCatalog | undefined
  /** The catalog, spawning on first use. Answers `undefined` when unreachable. */
  catalog(server: string): Promise<McpCatalog | undefined>
  /** Route one call. Throws `McpError`. */
  call(request: McpCallRequest): Promise<Json>
}

/** One dispatched tool call. */
export interface McpCallRequest {
  readonly server: string
  /** The server's own tool name. */
  readonly raw: string
  readonly publicName: string
  readonly args: Json
  readonly artifacts: ArtifactService
  readonly runId: string | undefined
}

/** What one run hands the decorator. */
export interface McpServiceInput {
  /** The tools the run already has; every other name goes here untouched. */
  readonly inner: ToolService
  /** The run's approval broker — the same one `consoleApproval` provides. */
  readonly approval: ApprovalService
  /** The run's artifact store, so a binary result is addressable by hash. */
  readonly artifacts: ArtifactService
  readonly runId?: string
  readonly nodeId?: string
  readonly log?: McpLog
}

/** The resolved half of a name, before any byte moves. */
interface ResolvedCall {
  readonly server: string
  readonly spec: McpServerSpec
  readonly raw: string
  readonly publicName: string
  readonly entry: McpToolEntry | undefined
  readonly catalog: McpCatalog | undefined
}

/** A public name already split into the two segments MCP routes on. */
interface ParsedName {
  readonly server: string
  readonly tool: string
}

/**
 * Wrap a run's tool service with every enabled MCP server.
 *
 * `list()` appends the catalogs in server-name order and drops an inner schema
 * an MCP tool shadows (MCP wins, warned once). `call()` routes a name that
 * parses as `mcp.<server>.<tool>` to the server it names, and hands every other
 * name — including `mcp.foo` with no second segment — to `inner` untouched,
 * because no catalog can claim one and `list()` therefore still advertises the
 * inner row for it. A name that parses is MCP's even when it is a mistake: an
 * unconfigured server or an unknown tool is an error the model reads, never a
 * fallback to whatever `inner` might have with that name.
 */
export function createMcpToolService(input: McpServiceInput, source: McpToolSource): ToolService {
  const log = input.log ?? silentMcpLog
  const userFile = mcpUserConfigPath()
  let warnedShadow = false

  /**
   * The `mcp.<server>.<tool>` decision for a name `call()` has already parsed,
   * or the error the model should read.
   */
  async function resolve(name: string, parsed: ParsedName): Promise<ResolvedCall> {
    const spec = source.config.servers.get(parsed.server)
    if (spec === undefined) {
      throw new McpError(
        'E_UNKNOWN_TOOL',
        `unknown tool "${name}"; no MCP server named "${parsed.server}" is configured`,
        { server: parsed.server, tool: name },
      )
    }
    if (spec.disabled) {
      throw new McpError(
        'E_DISABLED',
        `mcp: server "${spec.name}" is disabled in ${spec.source.path}; ` +
          `enable it with "z1 mcp add ${spec.name} --enabled"`,
        { server: spec.name, tool: name },
      )
    }

    // The catalog as the startup inventory left it. Using the cache here is what
    // makes "a rejected call never reaches a child" true: a prompt is decided
    // from what `tools/list` already said, never from a spawn this call caused.
    const catalog = source.cachedCatalog(parsed.server)
    if (catalog === undefined) {
      return {
        server: spec.name,
        spec,
        raw: parsed.tool,
        publicName: name,
        entry: undefined,
        catalog: undefined,
      }
    }

    // The catalog first: a name a collision gave to its winner belongs to the
    // winner, and only a name that exists *solely* as skipped is unregistered.
    const entry = catalog.tools.find((tool) => tool.publicName === name)
    if (entry === undefined) {
      const skipped = catalog.skipped.find((row) => row.publicName === name)
      if (skipped !== undefined) {
        // Both raw names are the server's own strings and this line is printed
        // and read by a model, so they are quoted through `sanitizeText`.
        const both =
          skipped.winner === undefined
            ? skipped.reason
            : `${skipped.reason} (raw names "${sanitizeText(skipped.winner, 64)}" and ` +
              `"${sanitizeText(skipped.raw, 64)}")`
        throw new McpError(
          'E_NOT_REGISTERED',
          `${name} is not registered on server "${spec.name}": ${both}`,
          { server: spec.name, tool: name },
        )
      }
      const closest = closestToolName(catalog.tools, name)
      const count = catalog.tools.length
      throw new McpError(
        'E_UNKNOWN_TOOL',
        `unknown tool "${name}" on server "${spec.name}"; tools/list returned ${String(count)} ` +
          `tool${count === 1 ? '' : 's'}${closest === undefined ? '' : `; the closest is "${closest}"`}`,
        { server: spec.name, tool: name },
      )
    }

    return { server: spec.name, spec, raw: entry.raw, publicName: name, entry, catalog }
  }

  /** Ask, unless the policy and the server's own hints say not to (§E.2). */
  async function approve(resolved: ResolvedCall, args: Json): Promise<void> {
    if (!needsApproval(resolved.spec.approval, resolved.entry)) return
    const request: ApprovalRequest = {
      action: 'tool.call',
      target: resolved.publicName,
      reason: approvalReason(resolved),
      preview: {
        server: resolved.server,
        tool: sanitizeText(resolved.raw, 120),
        args: previewArgs(args),
      },
    }
    // The run id is the identity that matters: the decorator is composed per
    // run, not per node, so a tool call has no node of its own to name. Both
    // fields are whatever the host passed, never invented here.
    const decision = await input.approval.request(request, {
      runId: input.runId ?? '',
      nodeId: input.nodeId ?? '',
    })
    if (decision === 'allowed-once') return
    throw new McpError(
      'E_REJECTED',
      `${resolved.publicName} was rejected by the approval broker (action tool.call). ` +
        `Run it interactively, or set "approval": "never" for server "${resolved.server}" ` +
        `in ${displayPath(userFile)}`,
      { server: resolved.server, tool: resolved.publicName },
    )
  }

  return {
    async list(): Promise<readonly ToolSchema[]> {
      const current = await input.inner.list()
      const catalogs: McpCatalog[] = []
      // Sequential on purpose: five servers starting at once is a different load
      // and a different failure from five starting one after another.
      for (const [name, spec] of source.config.servers) {
        if (spec.disabled) continue
        const catalog = await source.catalog(name)
        if (catalog !== undefined) catalogs.push(catalog)
      }

      const mcpSchemas: ToolSchema[] = []
      for (const catalog of catalogs) {
        for (const tool of catalog.tools) mcpSchemas.push(tool.schema)
      }
      const mcpNames = new Set(mcpSchemas.map((schema) => schema.name))
      const shadowed = current.filter((schema) => mcpNames.has(schema.name))
      if (shadowed.length > 0 && !warnedShadow) {
        warnedShadow = true
        log(
          'warn',
          `mcp: the wrapped service already advertises "${shadowed[0]?.name ?? ''}"; the MCP server answers that name`,
        )
      }
      // An MCP tool is appended last but wins: the inner copy is dropped so the
      // inventory never carries two rows with one name.
      return [...current.filter((schema) => !mcpNames.has(schema.name)), ...mcpSchemas]
    },

    // A name shaped `mcp.<server>.<tool>` is answered by a process z1 does not
    // control: its tool writes wherever that server's own runtime allows, which
    // is not something this side can name before the call. `opaque` is the only
    // honest declaration — a rewind then says "not restorable" instead of
    // recording a call that changed nothing. Every other name is `inner`'s to
    // declare, and the split is the same one `call()` makes: a name that parses
    // is MCP's even when it is a mistake.
    async mutations(name: string, args: Json): Promise<readonly ToolMutation[]> {
      if (parsePublicName(name) === undefined) return (await input.inner.mutations?.(name, args)) ?? []
      return [{ path: '', op: 'opaque' }]
    },

    async call(name: string, args: Json): Promise<Json> {
      const parsed = parsePublicName(name)
      // A name no catalog can produce is not MCP's to answer: `list()` advertised
      // the inner row for it, so the inner tool is the code that has to run.
      if (parsed === undefined) return await input.inner.call(name, args)
      const resolved = await resolve(name, parsed)
      await approve(resolved, args)
      return await source.call({
        server: resolved.server,
        raw: resolved.raw,
        publicName: resolved.publicName,
        args,
        artifacts: input.artifacts,
        runId: input.runId,
      })
    },
  }
}

/**
 * Why a person is being asked, in the words the console shows.
 *
 * The hint is the server's own claim, so the reason quotes it rather than
 * asserting what the tool does. The raw name is the server's string and this is
 * an approval surface: a name carrying a terminal escape would rewrite the row
 * the question is printed in, so it is quoted through `sanitizeText` — the
 * preview's `tool` field below the same way, because that is the same question.
 */
function approvalReason(resolved: ResolvedCall): string {
  const name = `MCP server "${resolved.server}" tool "${sanitizeText(resolved.raw, 64)}"`
  if (resolved.entry === undefined) {
    return `MCP server "${resolved.server}" has not listed its tools in this session`
  }
  if (resolved.spec.approval === 'always') return `${name} is asked for because this server is set to "always"`
  if (resolved.entry.annotations.destructiveHint === true) return `${name} is annotated destructive`
  return `${name} is not annotated read-only`
}

/**
 * Whether a call needs a person (§E.2).
 *
 * A hint is the **server's own claim**, so it can only choose whether a prompt
 * appears — never what the process may do. The controls that survive a lying
 * server are the config entry itself and `"approval": "always"`.
 */
export function needsApproval(policy: McpApproval, entry: McpToolEntry | undefined): boolean {
  if (policy === 'never') return false
  if (policy === 'always') return true
  if (entry === undefined) return true
  if (entry.annotations.destructiveHint === true) return true
  return entry.annotations.readOnlyHint !== true
}

/** `mcp.fs.read_file` → `{ server: 'fs', tool: 'read_file' }`. */
export function parsePublicName(name: string): { server: string; tool: string } | undefined {
  const match = /^mcp\.([^.]+)\.(.+)$/.exec(name)
  if (match === null) return undefined
  const server = match[1]
  const tool = match[2]
  if (server === undefined || tool === undefined) return undefined
  return { server, tool }
}

/** The arguments as a transcript line: whole when short, capped when not. */
function previewArgs(args: Json): Json {
  const json = JSON.stringify(args)
  if (json.length <= MAX_PREVIEW_ARGS_CHARS) return args
  return `${json.slice(0, MAX_PREVIEW_ARGS_CHARS)}… (${String(json.length)} characters)`
}

/** `~/.config/z1/mcp.json` rather than a home directory a transcript does not need. */
export function displayPath(path: string): string {
  const home = homedir()
  if (path === home) return '~'
  if (path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)) {
    return `~${path.slice(home.length).replaceAll('\\', '/')}`
  }
  return path
}
