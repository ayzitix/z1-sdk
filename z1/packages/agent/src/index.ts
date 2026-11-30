import type { GraphDocument, GraphEdge, GraphNode } from '@z1/graph'
import {
  checkImageParts,
  type ChatMessage,
  type Json,
  type MessagePart,
  type ModelHandle,
  type ToolSchema,
} from '@z1/node'
import {
  DEFAULT_SECTIONS,
  ROLE_SECTIONS,
  skillsSection,
  type PromptSection,
  type RoleId,
  type SkillLine,
} from '@z1/prompt'
import type { GraphTemplate, TemplateContext, TemplateRegistry } from '@z1/template'

export const PACKAGE = '@z1/agent'

/** Every built-in ships at this version until a breaking change forces a bump. */
const NODE_VERSION = '1.0.0'

export interface AgentGraphOptions {
  model: ModelHandle
  /** Role delta appended to the core prompt. Defaults to `coder`. */
  role?: RoleId
  /** Extra instructions, rendered as the last (custom) section. */
  system?: string
  /**
   * Installed skills this turn, as `{ name, description }`. Absent or empty
   * leaves the prompt without a `core.skills` section, so a run with no skills
   * is byte-identical to a run built before the section existed.
   */
  skills?: readonly SkillLine[]
  /**
   * Iteration cap of the `z1.flow.loop` body. Defaults to the schema ceiling
   * (10 000), which behaves as "no limit" for one turn; automated callers such
   * as `z1 eval` pass their own smaller cap.
   */
  maxSteps?: number
  tools?: readonly ToolSchema[]
  /** Token ceiling of the prompt stack. Defaults to the prompt package's own. */
  budgetTokens?: number
  /**
   * Context window of the routed model, in tokens. Providers rarely publish it
   * (`/models` carries id and owner only for most OpenAI-compatible endpoints),
   * so the caller sets it; the budget defaults to 128k and says so.
   */
  contextWindow?: number
  /** Room kept for the answer when the budget decides it is time to compact. */
  reserveTokens?: number
  /** Autonomy policy exposed to the prompt as `{{autonomy}}`. Defaults to `auto`. */
  autonomyPolicy?: string
  /**
   * Previous conversation turns, placed in the seed before the user prompt.
   * `system` entries are ignored: the prompt stack supplies the current system
   * message, so a caller may pass a whole loop transcript verbatim.
   */
  history?: readonly ChatMessage[]
  /**
   * Images this turn's user message carries, in order.
   *
   * They land on the seed's own user message and nowhere else — not on the
   * history, not on a later iteration — so a second turn never re-sends the
   * first turn's pictures. Capped by `checkImageParts`, which refuses rather
   * than trimming: half a screenshot is not a smaller screenshot.
   */
  parts?: readonly MessagePart[]
}

function node(id: string, type: string, x: number, y: number, config: Json = {}): GraphNode {
  return { id, type, version: NODE_VERSION, config, position: { x, y } }
}

function data(
  id: string,
  from: string,
  fromPort: string,
  to: string,
  toPort: string,
): GraphEdge {
  return { id, kind: 'data', from: { node: from, port: fromPort }, to: { node: to, port: toPort } }
}

function flow(
  id: string,
  from: string,
  fromPort: string,
  to: string,
  toPort: string,
): GraphEdge {
  return { id, kind: 'flow', from: { node: from, port: fromPort }, to: { node: to, port: toPort } }
}

/** Wire form of a model handle: only JSON, so it survives the journal and cache. */
function modelJson(handle: ModelHandle): Json {
  const entry: Record<string, Json> = { provider: handle.provider, model: handle.model }
  if (handle.credentialRef !== undefined) entry['credentialRef'] = handle.credentialRef
  if (handle.params !== undefined) entry['params'] = handle.params
  return entry
}

/**
 * Node config is JSON, and a `GraphDocument` has optional properties, so it is
 * copied field by field instead of being cast through an index signature.
 */
function graphJson(graph: GraphDocument): Json {
  return {
    schemaVersion: graph.schemaVersion,
    id: graph.id,
    ...(graph.title === undefined ? {} : { title: graph.title }),
    nodes: graph.nodes.map(
      (item): Json => ({
        id: item.id,
        type: item.type,
        version: item.version,
        config: item.config,
        position: { x: item.position.x, y: item.position.y },
        ...(item.label === undefined ? {} : { label: item.label }),
      }),
    ),
    edges: graph.edges.map(
      (item): Json => ({
        id: item.id,
        kind: item.kind,
        from: { node: item.from.node, port: item.from.port },
        to: { node: item.to.node, port: item.to.port },
      }),
    ),
  }
}

function toolsJson(tools: readonly ToolSchema[]): Json {
  return tools.map((tool): Json => {
    const entry: Record<string, Json> = {
      name: tool.name,
      parameters: tool.parameters,
    }
    if (tool.description !== undefined) entry['description'] = tool.description
    return entry
  })
}

/**
 * Image parts as node config.
 *
 * A digest plus four numbers: no bytes, so a seed stays small enough to journal
 * and to estimate. The field-by-field copy has the same reason as
 * {@link historyJson}'s: `ImagePart` is an interface, not `Json`.
 */
function partsJson(parts: readonly MessagePart[]): Json {
  return parts.map((part): Json => {
    const entry: Record<string, Json> = {
      kind: part.kind,
      mime: part.mime,
      digest: part.digest,
      bytes: part.bytes,
      width: part.width,
      height: part.height,
    }
    if (part.name !== undefined) entry['name'] = part.name
    return entry
  })
}

/**
 * History as node config. `ChatMessage` is an interface without an index
 * signature, so it is not assignable to `Json` (a cast through `unknown` would
 * only hide that). Copying field by field, like `toolsJson`, keeps the config
 * JSON-only: no `undefined` values and no host-only fields a caller may have
 * attached. Stale `system` messages are dropped here, once, for every caller.
 */
function historyJson(history: readonly ChatMessage[]): Json {
  return history
    .filter((message) => message.role !== 'system')
    .map((message): Json => {
      const entry: Record<string, Json> = { role: message.role, content: message.content }
      if (message.parts !== undefined && message.parts.length > 0) {
        entry['parts'] = partsJson(message.parts)
      }
      if (message.toolCallId !== undefined) entry['toolCallId'] = message.toolCallId
      if (message.toolCalls !== undefined) {
        entry['toolCalls'] = message.toolCalls.map(
          (call): Json => ({ id: call.id, name: call.name, arguments: call.arguments }),
        )
      }
      return entry
    })
}

/**
 * The map body: one tool call per assistant `toolCalls` entry. `core.input`
 * holds the map contract's `{ item, index }`, and the body publishes the tool
 * message so the caller can concat the whole array of results.
 */
function buildToolMapBody(): GraphDocument {
  return {
    schemaVersion: 1,
    id: 'agent.loop.tools',
    title: 'Tool calls',
    nodes: [
      node('mapInput', 'z1.core.input', 0, 0),
      node('itemName', 'z1.core.get', 220, -120, { path: 'item.name' }),
      node('itemArgs', 'z1.core.get', 220, 0, { path: 'item.arguments' }),
      node('itemId', 'z1.core.get', 220, 120, { path: 'item.id' }),
      node('mapCall', 'z1.tool.call', 440, 0),
      // The one split between a tool result's text and the image parts it
      // carries: the clip node below owns text and must never see a part, and
      // the message node needs the parts beside the text, not inside it.
      node('mapParts', 'z1.image.parts', 495, 0),
      // A tool result becomes message content; clipping here bounds the
      // transcript without changing what the tool returned on disk.
      node('mapClip', 'z1.ctx.clip', 550, 0),
      node('mapMessage', 'z1.core.message', 660, 0, { role: 'tool' }),
      node('mapOut', 'z1.core.output', 880, 0, { port: 'value' }),
    ],
    edges: [
      data('m1', 'mapInput', 'value', 'itemName', 'value'),
      data('m2', 'mapInput', 'value', 'itemArgs', 'value'),
      data('m3', 'mapInput', 'value', 'itemId', 'value'),
      data('m4', 'itemName', 'value', 'mapCall', 'name'),
      data('m5', 'itemArgs', 'value', 'mapCall', 'args'),
      data('m6', 'mapCall', 'result', 'mapParts', 'value'),
      data('m6b', 'mapParts', 'text', 'mapClip', 'value'),
      data('m6c', 'itemName', 'value', 'mapClip', 'name'),
      // The clipped text is the message content, as before; the parts ride
      // beside it rather than inside it.
      data('m6d', 'mapClip', 'value', 'mapMessage', 'content'),
      data('m6e', 'mapParts', 'parts', 'mapMessage', 'parts'),
      data('m7', 'itemId', 'value', 'mapMessage', 'toolCallId'),
      data('m8', 'mapMessage', 'message', 'mapOut', 'value'),
      flow('mf1', 'mapInput', 'out', 'itemName', 'in'),
      flow('mf2', 'itemName', 'out', 'itemArgs', 'in'),
      flow('mf3', 'itemArgs', 'out', 'itemId', 'in'),
      flow('mf4', 'itemId', 'out', 'mapCall', 'in'),
      flow('mf5', 'mapCall', 'out', 'mapParts', 'in'),
      flow('mf5a', 'mapParts', 'out', 'mapClip', 'in'),
      flow('mf5b', 'mapClip', 'out', 'mapMessage', 'in'),
      flow('mf6', 'mapMessage', 'out', 'mapOut', 'in'),
    ],
  }
}

/**
 * The loop body: one model turn, then either a tool round trip or the final
 * answer. Every assembly node is gated on its branch's flow token, and the two
 * branch-local results reach `core.merge` only through the taken side, so a
 * merge can never fire on the untaken branch.
 *
 * The tool branch maps over every entry of `chat.toolCalls`, so one assistant
 * message with N calls becomes N tool messages. The assistant message (with all
 * its `toolCalls`) is appended first, then the mapped messages are spread after
 * it, so the transcript keeps one `tool_call_id` per tool message, in order.
 */
function buildLoopBody(options: AgentGraphOptions): GraphDocument {
  // The system prompt is never baked into config: it arrives in the seed as a
  // system message and is also exposed on the chat `system` port.
  const chatConfig: Record<string, Json> = { model: modelJson(options.model) }

  // Explicit tools are a declaration the caller made, so they stay a const and
  // override whatever the runtime exposes (tests and total conversions rely on
  // it). Without them the body asks the run's tool service what is available,
  // so the model sees the live toolset instead of a stale snapshot.
  const explicitTools = options.tools ?? []
  const usesExplicitTools = explicitTools.length > 0
  const tools = usesExplicitTools
    ? node('tools', 'z1.core.const', 220, -140, { value: toolsJson(explicitTools) })
    : node('tools', 'z1.tools.list', 220, -140)
  // Both declarations feed `chat.tools`, but their source ports differ: a const
  // publishes `value`, the list publishes `tools`.
  const toolsPort = usesExplicitTools ? 'value' : 'tools'

  return {
    schemaVersion: 1,
    id: 'agent.loop.body',
    title: 'Agent loop body',
    nodes: [
      node('body', 'z1.core.input', 0, 0),
      node('messages', 'z1.core.get', 220, 0, { path: 'value' }),
      // Observe-only: reports the transcript size, drops nothing, so the
      // journal records how close a turn came to the window.
      node('budget', 'z1.ctx.budget', 330, 0, {
        ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
        ...(options.reserveTokens === undefined ? {} : { reserveTokens: options.reserveTokens }),
      }),
      // Compaction is flow-gated on the budget, so a transcript that fits is
      // passed through byte-identical and no summary call is made.
      node('ctxGate', 'z1.flow.if', 440, -360),
      node('ctxCompact', 'z1.ctx.compact', 550, 160),
      node('ctxSummary', 'z1.ctx.summarize', 660, 160, chatConfig),
      node('ctxMerge', 'z1.core.merge', 770, 0),
      // The seed's first entry is the system message built from the prompt
      // stack; it feeds the chat's `system` port and the message list alike.
      node('systemText', 'z1.core.get', 440, -300, { path: '0.content' }),
      // Root, so the tool declaration is available on every iteration.
      tools,
      node('chat', 'z1.llm.chat', 440, 0, chatConfig),
      node('branch', 'z1.flow.if', 660, 0),
      // The chat `message` carries every `toolCalls` entry, so the assistant
      // message is also what the map iterates over.
      node('assistantMsg', 'z1.core.message', 880, -120, { role: 'assistant' }),
      node('toolMap', 'z1.flow.map', 880, 120, { body: graphJson(buildToolMapBody()) }),
      node('thenConcat', 'z1.core.concat', 1100, -60),
      node('thenMsgs', 'z1.core.concat', 1320, 20),
      // A step whose every tool result is a background launch has handed its
      // work off: the child keeps running on its own and the parent's turn is
      // over. Asking the model again would produce a "delegated, waiting"
      // message and keep the prompt busy while nothing is being decided.
      // The node's `value` *is* the loop's `done`, so no extra branch is
      // needed: `true` completes the turn, `false` asks the model again.
      node('handOff', 'z1.tool.background', 1540, -180),
      // A second, flow-gated read of the loop input: only the else branch runs it.
      node('elseMessages', 'z1.core.get', 880, 340, { path: 'value' }),
      node('elseMsgs', 'z1.core.concat', 1100, 340),
      node('elseDone', 'z1.core.value', 1320, 340, { value: true }),
      node('messagesMerge', 'z1.core.merge', 1760, 0),
      node('doneMerge', 'z1.core.merge', 1760, -180),
      node('outValue', 'z1.core.output', 1980, 0, { port: 'value' }),
      node('outDone', 'z1.core.output', 1980, -180, { port: 'done' }),
    ],
    edges: [
      // Data
      data('d1', 'body', 'value', 'messages', 'value'),
      data('d2', 'messages', 'value', 'budget', 'messages'),
      data('d2b', 'budget', 'messages', 'ctxCompact', 'messages'),
      data('d2c', 'budget', 'messages', 'ctxMerge', 'b'),
      data('d2d', 'ctxCompact', 'messages', 'ctxSummary', 'messages'),
      data('d2e', 'ctxSummary', 'messages', 'ctxMerge', 'a'),
      data('d2f', 'ctxMerge', 'value', 'chat', 'messages'),
      data('d2g', 'budget', 'over', 'ctxGate', 'condition'),
      data('d2h', 'tools', toolsPort, 'ctxSummary', 'tools'),
      data('d3', 'tools', toolsPort, 'chat', 'tools'),
      data('d4', 'chat', 'hasToolCalls', 'branch', 'condition'),
      data('d5', 'chat', 'text', 'assistantMsg', 'content'),
      data('d6', 'chat', 'toolCalls', 'assistantMsg', 'toolCalls'),
      data('d7', 'chat', 'toolCalls', 'toolMap', 'items'),
      // The compacted transcript is the loop state: without this the checkpoint
      // only reaches `chat` and the next iteration starts from the raw history.
      data('d8', 'ctxMerge', 'value', 'thenConcat', 'a'),
      data('d9', 'assistantMsg', 'message', 'thenConcat', 'b'),
      data('d10', 'thenConcat', 'value', 'thenMsgs', 'a'),
      data('d11', 'toolMap', 'results', 'thenMsgs', 'b'),
      // The hand-off check reads the mapped tool messages: a launch is visible
      // only in their content, never in the assistant text.
      data('d11b', 'toolMap', 'results', 'handOff', 'results'),
      data('d12', 'thenMsgs', 'value', 'messagesMerge', 'a'),
      data('d13', 'body', 'value', 'elseMessages', 'value'),
      data('d14', 'ctxMerge', 'value', 'elseMsgs', 'a'),
      data('d15', 'chat', 'message', 'elseMsgs', 'b'),
      data('d16', 'elseMsgs', 'value', 'messagesMerge', 'b'),
      data('d17', 'handOff', 'value', 'doneMerge', 'a'),
      data('d18', 'elseDone', 'value', 'doneMerge', 'b'),
      data('d19', 'messagesMerge', 'value', 'outValue', 'value'),
      data('d20', 'doneMerge', 'value', 'outDone', 'value'),
      data('d21', 'body', 'value', 'systemText', 'value'),
      data('d22', 'systemText', 'value', 'chat', 'system'),
      // Flow
      flow('f1', 'body', 'out', 'messages', 'in'),
      flow('f2', 'messages', 'out', 'systemText', 'in'),
      flow('f3', 'systemText', 'out', 'ctxGate', 'in'),
      flow('f3b', 'ctxGate', 'then', 'ctxCompact', 'in'),
      flow('f3c', 'ctxCompact', 'out', 'ctxSummary', 'in'),
      flow('f3d', 'ctxSummary', 'out', 'ctxMerge', 'in'),
      flow('f3e', 'ctxGate', 'else', 'ctxMerge', 'in'),
      flow('f3f', 'ctxMerge', 'out', 'chat', 'in'),
      flow('f4', 'chat', 'out', 'branch', 'in'),
      flow('f5', 'branch', 'then', 'assistantMsg', 'in'),
      flow('f6', 'assistantMsg', 'out', 'toolMap', 'in'),
      flow('f7', 'toolMap', 'out', 'thenConcat', 'in'),
      flow('f8', 'thenConcat', 'out', 'thenMsgs', 'in'),
      flow('f9', 'thenMsgs', 'out', 'handOff', 'in'),
      flow('f10', 'branch', 'else', 'elseMessages', 'in'),
      flow('f11', 'elseMessages', 'out', 'elseMsgs', 'in'),
      flow('f12', 'elseMsgs', 'out', 'elseDone', 'in'),
      // Both branch tokens converge; only the taken one is ever propagated.
      flow('f13', 'thenMsgs', 'out', 'messagesMerge', 'in'),
      flow('f14', 'elseMsgs', 'out', 'messagesMerge', 'in'),
      flow('f15', 'handOff', 'out', 'doneMerge', 'in'),
      flow('f16', 'elseDone', 'out', 'doneMerge', 'in'),
      flow('f17', 'messagesMerge', 'out', 'outValue', 'in'),
      flow('f18', 'doneMerge', 'out', 'outDone', 'in'),
    ],
  }
}

interface PromptChain {
  readonly nodes: GraphNode[]
  readonly edges: GraphEdge[]
  /** First `z1.core.concat` of the fragment chain (the flow entry). */
  readonly first: string
  /** Last `z1.core.concat`, whose value feeds the stack. */
  readonly last: string
}

/** A prompt section plus the builder-only flag `z1.prompt.section` understands. */
type AgentSection = PromptSection & { literal?: boolean }

/**
 * The system prompt as a visible graph: context → one section per default,
 * role delta, memory and custom, then a concat chain the stack consumes.
 */
function promptChain(options: AgentGraphOptions): PromptChain {
  const role = options.role ?? 'coder'
  const sections: AgentSection[] = [
    ...DEFAULT_SECTIONS,
    ROLE_SECTIONS[role],
    { id: 'context.memory', slot: 'context', priority: 0, required: false, body: '{{memory}}' },
  ]
  if (options.system !== undefined) {
    sections.push({
      id: 'custom.instructions',
      slot: 'custom',
      priority: 1000,
      required: false,
      body: options.system,
      // The caller's own words, not a template: `{{…}}` in a custom system
      // prompt is part of the prompt, so it must not be substituted.
      literal: true,
    })
  }
  // The skills list is data discovered at runtime, not a template: it enters
  // the graph with `literal: true` for the same reason the custom prompt does,
  // so a `{{…}}` inside a skill description can never be substituted.
  const skills = skillsSection(options.skills ?? [])
  if (skills !== undefined) sections.push({ ...skills, literal: true })

  const nodes: GraphNode[] = [
    node('promptTools', 'z1.core.const', 0, 240, {
      value: toolsJson(options.tools ?? []),
    }),
    node('promptAutonomy', 'z1.core.const', 0, 380, {
      value: options.autonomyPolicy ?? 'auto',
    }),
    // Reserved: the run's graph description is not part of the prompt yet.
    node('promptGraph', 'z1.core.const', 0, 520, { value: {} }),
    node('promptContext', 'z1.prompt.context', 220, 380),
    node('promptFragments', 'z1.core.const', 440, 200, { value: [] }),
  ]
  const edges: GraphEdge[] = [
    data('pc.memory', 'memory', 'text', 'promptContext', 'memory'),
    data('pc.tools', 'promptTools', 'value', 'promptContext', 'tools'),
    data('pc.autonomy', 'promptAutonomy', 'value', 'promptContext', 'autonomy'),
    data('pc.graph', 'promptGraph', 'value', 'promptContext', 'graph'),
  ]

  for (const [index, section] of sections.entries()) {
    const id = `promptSection.${section.id}`
    const config: Record<string, Json> = {
      id: section.id,
      slot: section.slot,
      priority: section.priority,
      required: section.required === true,
      body: section.body,
    }
    if (section.literal === true) config['literal'] = true
    nodes.push(node(id, 'z1.prompt.section', 440, 360 + index * 150, config))
    edges.push(data(`ps.vars.${section.id}`, 'promptContext', 'vars', id, 'vars'))
  }

  // `a` is the previous array, `b` the next fragment: the stack receives the
  // same order the sections were declared in.
  let previous = 'promptFragments'
  for (const [index, section] of sections.entries()) {
    const id = `promptConcat${String(index)}`
    nodes.push(node(id, 'z1.core.concat', 660, 1980 + index * 90))
    edges.push(data(`ps.a.${String(index)}`, previous, 'value', id, 'a'))
    edges.push(
      data(`ps.b.${String(index)}`, `promptSection.${section.id}`, 'fragment', id, 'b'),
    )
    if (index > 0) {
      edges.push(flow(`ps.flow.${String(index)}`, previous, 'out', id, 'in'))
    }
    previous = id
  }

  const stackConfig: Record<string, Json> = {}
  if (options.budgetTokens !== undefined) stackConfig['budgetTokens'] = options.budgetTokens
  nodes.push(node('promptStack', 'z1.prompt.stack', 1200, 1980, stackConfig))
  edges.push(data('ps.stack', previous, 'value', 'promptStack', 'fragments'))

  return { nodes, edges, first: 'promptConcat0', last: previous }
}

/**
 * The default agent loop as a real graph: compose the system prompt from
 * sections, seed the transcript with that system message plus the user prompt,
 * run `z1.flow.loop` over the model/tool body, then publish the last message's
 * content — but only when the loop reported `completed`. Hitting the step cap
 * means the transcript ends inside a tool round trip, so the graph fails with a
 * clear error instead of publishing tool JSON as the answer. No host-side loop
 * is hidden behind a custom node.
 */
export function buildAgentGraph(options: AgentGraphOptions): GraphDocument {
  const maxSteps = options.maxSteps ?? 10_000
  // `maxSteps` also feeds the loop's `maxIterations` schema (integer, min 1);
  // failing here names the option instead of surfacing a graph validation code.
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new Error('maxSteps must be >= 1')
  }
  // A role name is data at the template boundary and a plain string here, so an
  // unknown one is rejected with the role list instead of failing later on an
  // undefined section lookup.
  templateRole(options.role)
  // Refused here, before a runtime is opened, so no caller can smuggle a fifth
  // image or a ninth megabyte past whatever surface collected them. The console
  // checks the same function at attach time; this is the authority.
  const turnParts = options.parts ?? []
  const imageProblem = checkImageParts(turnParts)
  if (imageProblem !== undefined) throw new Error(imageProblem)
  const prompt = promptChain(options)
  // The transcript is data the caller owns, so it is put in the seed here where
  // that node is built, instead of a post-hoc patch of the finished document.
  // Only `seedEmpty` is filled; `promptHead` (the system message) is untouched.
  const seedValue = historyJson(options.history ?? [])
  return {
    schemaVersion: 1,
    id: 'agent.loop',
    title: 'Agent loop',
    nodes: [
      node('input', 'z1.core.input', 0, 0),
      // Memory is a root: it reads the run's own tree, not the prompt.
      node('memory', 'z1.memory.context', 0, -140),
      node('userMessage', 'z1.core.message', 220, 0, { role: 'user' }),
      // The stack text is materialized as the transcript's system message; the
      // body reads it back from the seed to fill the chat `system` port.
      node('promptMessage', 'z1.core.message', 880, -300, { role: 'system' }),
      node('promptEmpty', 'z1.core.const', 660, -300, { value: [] }),
      node('promptHead', 'z1.core.concat', 1100, -300),
      node('seedEmpty', 'z1.core.const', 660, 120, { value: seedValue }),
      // This turn's images, as a branch-local constant: they reach `userMessage`
      // and nothing else, so an iteration of the loop cannot pick them up.
      node('turnParts', 'z1.core.const', 440, 120, { value: partsJson(turnParts) }),
      node('seedUser', 'z1.core.concat', 880, 120),
      node('seed', 'z1.core.concat', 1320, 0),
      node('loop', 'z1.flow.loop', 1540, 0, {
        body: graphJson(buildLoopBody(options)),
        maxIterations: maxSteps,
      }),
      // The loop's own `completed` flag decides whether the transcript ended on
      // an assistant answer or was cut short by the cap.
      node('doneCheck', 'z1.flow.if', 1760, 0),
      // The transcript's last message is a tool result whenever the turn closed
      // on a hand-off (the model launched work and stopped). The answer the
      // user reads is the last thing the *model* said, so it is read by role
      // rather than by position.
      node('lastText', 'z1.core.lastText', 1980, 0),
      node('output', 'z1.core.output', 2200, 0, { port: 'output' }),
      node('fail', 'z1.core.fail', 1980, -180, {
        message: `step limit reached after ${String(maxSteps)} steps`,
      }),
      ...prompt.nodes,
    ],
    edges: [
      data('d1', 'input', 'value', 'userMessage', 'content'),
      data('d1p', 'turnParts', 'value', 'userMessage', 'parts'),
      data('d12', 'promptStack', 'text', 'promptMessage', 'content'),
      data('d2', 'userMessage', 'message', 'seedUser', 'b'),
      data('d3', 'seedEmpty', 'value', 'seedUser', 'a'),
      data('d4', 'promptMessage', 'message', 'promptHead', 'b'),
      data('d5', 'promptEmpty', 'value', 'promptHead', 'a'),
      data('d6', 'promptHead', 'value', 'seed', 'a'),
      data('d7', 'seedUser', 'value', 'seed', 'b'),
      data('d8', 'seed', 'value', 'loop', 'seed'),
      data('d9', 'loop', 'result', 'lastText', 'items'),
      data('d11', 'lastText', 'value', 'output', 'value'),
      data('d13', 'loop', 'completed', 'doneCheck', 'condition'),
      ...prompt.edges,
      flow('f1', 'input', 'out', prompt.first, 'in'),
      flow('f2', prompt.last, 'out', 'userMessage', 'in'),
      flow('f3', 'userMessage', 'out', 'promptMessage', 'in'),
      flow('f4', 'promptMessage', 'out', 'promptHead', 'in'),
      flow('f5', 'promptHead', 'out', 'seedUser', 'in'),
      flow('f6', 'seedUser', 'out', 'seed', 'in'),
      flow('f7', 'seed', 'out', 'loop', 'in'),
      flow('f8', 'loop', 'out', 'doneCheck', 'in'),
      flow('f9', 'doneCheck', 'then', 'lastText', 'in'),
      flow('f11', 'lastText', 'out', 'output', 'in'),
      flow('f12', 'doneCheck', 'else', 'fail', 'in'),
    ],
  }
}

/** The example graph: deterministic mock provider, no credential needed. */
export const agentLoopExample: GraphDocument = buildAgentGraph({
  model: { provider: 'mock', model: 'mock-1' },
})

function isRoleId(value: string): value is RoleId {
  return Object.prototype.hasOwnProperty.call(ROLE_SECTIONS, value)
}

/** A role name is data, so an unknown one names the role instead of failing in a node. */
function templateRole(role: string | undefined): RoleId | undefined {
  if (role === undefined) return undefined
  if (!isRoleId(role)) {
    throw new Error(`unknown role "${role}"; expected ${Object.keys(ROLE_SECTIONS).join(', ')}`)
  }
  return role
}

/**
 * The agent loop as a template: `kind: 'builder'` because its graph depends on
 * the model, tools and prompt settings the caller supplies.
 */
export const agentTemplate: GraphTemplate = {
  kind: 'builder',
  id: 'agent.loop',
  version: '1.0.0',
  title: 'Agent loop',
  description: 'Prompt stack, model turn, tool round trip and final answer as one graph.',
  build(context: TemplateContext): GraphDocument {
    const role = templateRole(context.role)
    return buildAgentGraph({
      model: context.model ?? { provider: 'mock', model: 'mock-1' },
      ...(role === undefined ? {} : { role }),
      ...(context.tools === undefined ? {} : { tools: context.tools }),
      ...(context.maxSteps === undefined ? {} : { maxSteps: context.maxSteps }),
      ...(context.system === undefined ? {} : { system: context.system }),
      ...(context.budgetTokens === undefined ? {} : { budgetTokens: context.budgetTokens }),
      ...(context.contextWindow === undefined ? {} : { contextWindow: context.contextWindow }),
      ...(context.reserveTokens === undefined ? {} : { reserveTokens: context.reserveTokens }),
    })
  },
}

/** Register the built-in templates; the registry stays the caller's. */
export function registerAgentTemplates(registry: TemplateRegistry): void {
  registry.register(agentTemplate)
}
