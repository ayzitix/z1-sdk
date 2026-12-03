/**
 * The `tool.create` decorator.
 *
 * One tool sits next to the tools a run already has: the model asks for a tool
 * in plain language, and the answer is a reviewed, built, smoke-tested
 * **proposal** with a capability summary a person can approve. Interactive
 * hosts may also expose the separately confirmed install tool.
 *
 * Everything the model sends is validated here by hand, in the shape the other
 * tool services refuse in (`tool-gate.ts`, `tool-composite.ts`): a structured
 * error naming the field, thrown before the port is touched, so a malformed call
 * can never start a model run that spends a budget on nothing.
 *
 * @module @z1/tool-creator/service
 */

import { join, resolve } from 'node:path'

import type { Json, ToolSchema } from '@z1/node'
import type { ToolMutation, ToolService } from '@z1/runtime'

import { ToolCreatorError, ToolCreatorUnavailableError, toolCreatorErrorTap } from './errors.ts'
import type { ToolCreatorErrorTap } from './errors.ts'
import { TOOL_INSTALL_NAME, toolInstallSchema } from './install-session.ts'
import type { ToolInstallSession } from './install-session.ts'
import { loadToolCreatorPort } from './port.ts'
import { toolInstallNext } from './types.ts'
import type { ToolCreationRequest, ToolCreatorPort, ToolGenerate, ToolProposalSummary } from './types.ts'

/** The name reserved for drafting a tool. */
export const TOOL_CREATE_NAME = 'tool.create'

/**
 * Where z2q writes a proposal, relative to the workspace: the `.z2q` root the
 * installed tools are read from, so a proposal and the tool installed from it
 * live in one tree.
 */
const TOOL_PROPOSALS_DIR = join('.z2q', 'proposals')

/** The switch the bootstrap reads; `1` (or `true`) turns the decorator on. */
export const TOOL_CREATOR_ENV = 'Z1_TOOL_CREATOR'

/** The sdk's own cap, so a name it would refuse is refused here first. */
export const MAX_TOOL_CREATE_NAME_LENGTH = 64

/** The sdk's own cap on `purpose`. */
export const MAX_TOOL_CREATE_PURPOSE_LENGTH = 2000

/**
 * `tool.<slug>`: the prefix, then lowercase letters, digits and dashes.
 *
 * Stricter than the sdk's name pattern on purpose. The creator accepts a bare
 * phrase and normalises it, but a tool the model asks for is a *name* a person
 * will read in an approval prompt, and `nope` or a path-like `tool..x` must be
 * refused here rather than becoming a directory somewhere.
 */
const TOOL_NAME_PATTERN = /^tool\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** The levels every z1 service logger takes (`ModuleServiceLogLevel`). */
export type ToolCreatorLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** What the decorator needs from its host. */
export interface ToolCreatorServiceOptions {
  /** The tools the agent already has. */
  inner: ToolService
  /** The workspace a proposal's smoke test runs against. */
  workspace: string
  /** The port, or a promise for it. Absent → `tool.create` loads the sdk lazily. */
  port?: ToolCreatorPort | Promise<ToolCreatorPort>
  /** Injected by the host; the same hook `createToolCreator` takes. */
  generate?: ToolGenerate
  /** Account label for an interactive approval record. */
  approvedBy?: string
  installSession?: ToolInstallSession
  log?: (level: ToolCreatorLogLevel, message: string, data?: Json) => void
}

/** Model-facing declaration of `tool.create`. Runtime validation is stricter. */
export const toolCreateSchema: ToolSchema = {
  name: TOOL_CREATE_NAME,
  description: [
    'Draft a Z1 tool. Specify its inputs and defaults, the JSON it should return, and any file, network, or process access it needs.',
    'A clock can be requested with {"name":"tool.clock","purpose":"Return UTC time as ISO 8601 or Unix seconds. Default to ISO.","examples":[{},{"format":"unix"}]}.',
    'Each entry in examples is an argument object used to call the new tool. Supply an example with all required inputs, or omit examples when {} is valid.',
    'Z1 reviews and builds the proposal, smoke-tests tools with no external grants, and reports the requested permissions. If the user wants installation, use tool.install and its confirmation prompt when available. If unavailable, give the user the manual command to run themselves.',
  ].join(' '),
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'purpose'],
    properties: {
      name: {
        type: 'string',
        maxLength: MAX_TOOL_CREATE_NAME_LENGTH,
        description:
          'The tool name: "tool." followed by a lowercase slug of letters, digits and dashes, for example "tool.find-todos".',
      },
      purpose: {
        type: 'string',
        maxLength: MAX_TOOL_CREATE_PURPOSE_LENGTH,
        description: 'Describe what the tool does, which inputs are required, defaults, and the JSON it returns. Include units or time zone when relevant.',
      },
      examples: {
        type: 'array',
        items: { type: 'object', additionalProperties: true },
        description:
          'Optional array of argument objects matching the new tool schema, such as [{},{"format":"unix"}] for a clock. Each object is a smoke-test input.',
      },
    },
  },
}

/**
 * Is the decorator enabled for this process?
 *
 * On by default: `tool.create` is a system tool — it shows up in every listing
 * and is refused by `delete`, so the only way to remove it is at its source.
 * `Z1_TOOL_CREATOR` set to `0`, `false`, `off` or `no` (trimmed, any case) turns
 * it off; an unset, empty or unknown value leaves it on. The bootstrap reads its
 * resolved environment, not `process.env` directly, so a test or a host that
 * supplies `env` decides for itself.
 */
export function toolCreatorEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = env[TOOL_CREATOR_ENV]?.trim().toLowerCase()
  if (value === undefined || value === '') return true
  return value !== '0' && value !== 'false' && value !== 'off' && value !== 'no'
}

/**
 * Wrap a tool service with `tool.create` and optional interactive installation.
 *
 * `list()` appends the schema to the inner inventory in the inner order, drops
 * an inner row already named `tool.create` so the name appears once, and
 * `call()` routes every other name to `inner` untouched — same arguments, same
 * result, same throw. Without a port the tool loads the sdk lazily on the first
 * call and answers with a `tool_creator_unavailable` error naming
 * `Z1_TOOL_SDK_PATH` when it is not there.
 */
export function createToolCreatorService(options: ToolCreatorServiceOptions): ToolService {
  const { inner, workspace, generate, log, installSession } = options
  const injected = options.port
  // Absolute, so a checkpoint store whose workspace is not this one refuses the
  // path instead of capturing the same relative name in a different tree.
  const proposalsDir = resolve(workspace, TOOL_PROPOSALS_DIR)
  let loading: Promise<ToolCreatorPort> | undefined
  let warnedCollision = false

  /**
   * The port, loaded at most once per service.
   *
   * A failed load is not cached: a person who sets `Z1_TOOL_SDK_PATH` after the
   * first refusal must be able to try again without a new process.
   */
  async function resolvePort(): Promise<ToolCreatorPort> {
    if (injected !== undefined) return await injected
    loading ??= loadToolCreatorPort({
      workspace,
      ...(generate === undefined ? {} : { generate }),
    })
    try {
      return await loading
    } catch (error) {
      loading = undefined
      throw error
    }
  }

  return {
    async list(): Promise<readonly ToolSchema[]> {
      const current = await inner.list()
      if (!warnedCollision && current.some((schema) => schema.name === TOOL_CREATE_NAME)) {
        warnedCollision = true
        log?.(
          'warn',
          `tool create: the wrapped service already advertises "${TOOL_CREATE_NAME}"; the creator's tool answers that name`,
        )
      }
      // The creator's row sits last and wins: an inner row for the same name is
      // dropped, because the inventory never carries two rows with one name —
      // a provider refuses a duplicate function name and the whole request with
      // it, which would turn a shadowing into a failed run.
      return [
        ...current.filter((schema) => schema.name !== TOOL_CREATE_NAME && schema.name !== TOOL_INSTALL_NAME),
        toolCreateSchema,
        ...(installSession === undefined ? [] : [toolInstallSchema]),
      ]
    },

    // A proposal is one new directory per call —
    // `<workspace>/.z2q/proposals/<name>-<attempts>-<clock>` — so the name and
    // the attempt count are decided inside z2q and the root is the only path the
    // arguments can name. `mkdir` is what the call does to it: a checkpoint that
    // reports the root created, and one that records nothing when it was already
    // there, because this layer cannot promise to restore files it did not name.
    // Every other name is `inner`'s to declare.
    async mutations(name: string, args: Json): Promise<readonly ToolMutation[]> {
      if (name === TOOL_INSTALL_NAME) return []
      if (name !== TOOL_CREATE_NAME) return (await inner.mutations?.(name, args)) ?? []
      return [{ path: proposalsDir, op: 'mkdir' }]
    },

    async call(name: string, args: Json): Promise<Json> {
      if (name === TOOL_INSTALL_NAME) {
        if (installSession === undefined) {
          throw new ToolCreatorError('install_failed', 'tool.install requires an interactive host')
        }
        try {
          return await installSession.call(args)
        } catch (error) {
          if (error instanceof ToolCreatorError) throw error
          throw new ToolCreatorError('install_failed', error instanceof Error ? error.message : String(error), { cause: error })
        }
      }
      if (name !== TOOL_CREATE_NAME) return await inner.call(name, args)

      const request = parseRequest(args)

      let port: ToolCreatorPort
      try {
        port = await resolvePort()
      } catch (error) {
        const tapped = tapOrFail(error)
        log?.('warn', `tool create: unavailable: ${tapped.message}`)
        throw raised(tapped, error)
      }

      let summary: ToolProposalSummary
      try {
        summary = await port.propose(request, { workspace })
      } catch (error) {
        const tapped = tapOrFail(error)
        log?.('error', `tool create: "${request.name}" failed: ${tapped.message}`)
        throw raised(tapped, error)
      }

      log?.(
        'info',
        `tool create: proposal "${summary.name}" ${summary.version} at ${summary.projectDir} (attempts ${String(summary.attempts)}, risk ${summary.capabilities.risk})`,
      )
      const install = port.installProposal?.bind(port)
      const proposalId = install === undefined ? undefined : installSession?.register(summary, () =>
        install(summary, { approvedBy: options.approvedBy ?? 'interactive user' }),
      )
      return proposalJson(summary, proposalId)
    },
  }
}

/**
 * Validate a `tool.create` call.
 *
 * The schema the model saw is an advertisement; this is the boundary. Every
 * refusal names the field and keeps the port untouched.
 */
function parseRequest(args: Json): ToolCreationRequest {
  if (!isRecord(args)) {
    throw invalid('tool.create takes an object with "name" and "purpose"')
  }
  const rawName = args['name']
  if (typeof rawName !== 'string') {
    throw invalid('"name" must be a string shaped like "tool.<slug>"')
  }
  const name = rawName.trim()
  if (name === TOOL_INSTALL_NAME || name === TOOL_CREATE_NAME) {
    throw invalid(`"${name}" is reserved for Z1`)
  }
  if (!TOOL_NAME_PATTERN.test(name) || name.length > MAX_TOOL_CREATE_NAME_LENGTH) {
    throw invalid(
      `"name" must be "tool.<slug>" — lowercase letters, digits and dashes after "tool.", at most ${String(MAX_TOOL_CREATE_NAME_LENGTH)} characters — got ${JSON.stringify(rawName)}`,
    )
  }

  const rawPurpose = args['purpose']
  if (typeof rawPurpose !== 'string') {
    throw invalid('"purpose" must be a string of one or two sentences')
  }
  const purpose = rawPurpose.trim()
  if (purpose.length === 0) {
    throw invalid('"purpose" must say what the tool has to do')
  }
  if (purpose.length > MAX_TOOL_CREATE_PURPOSE_LENGTH) {
    throw invalid(
      `"purpose" must be at most ${String(MAX_TOOL_CREATE_PURPOSE_LENGTH)} characters, got ${String(purpose.length)}`,
    )
  }

  const rawExamples = args['examples']
  if (rawExamples === undefined) return { name, purpose }
  if (!Array.isArray(rawExamples)) {
    throw invalid('"examples" must be an array of argument objects, for example [{ "format": "iso" }]')
  }
  for (const [index, example] of rawExamples.entries()) {
    if (!isRecord(example) || !isJsonValue(example)) {
      throw invalid(`"examples[${String(index)}]" must be a JSON argument object, for example { "format": "iso" }`)
    }
  }
  return { name, purpose, examples: [...rawExamples] }
}

/** The model gets a proposal ID only when the host supports interactive installation. */
function proposalJson(summary: ToolProposalSummary, proposalId: string | undefined): Json {
  return {
    name: summary.name,
    version: summary.version,
    sha256: summary.sha256,
    projectDir: summary.projectDir,
    attempts: summary.attempts,
    history: summary.history.map((attempt) => [...attempt]),
    smoke: {
      ok: summary.smoke.ok,
      ...(summary.smoke.skipped === undefined ? {} : { skipped: summary.smoke.skipped }),
      runs: summary.smoke.runs.map((run) => ({
        ok: run.ok,
        denied: run.denied,
        ...(run.code === undefined ? {} : { code: run.code }),
      })),
    },
    capabilities: { lines: [...summary.capabilities.lines], risk: summary.capabilities.risk },
    ...(proposalId === undefined ? {} : { proposalId }),
    next: proposalId === undefined
      ? toolInstallNext(summary.projectDir)
      : 'If tool.install is available and the user requested installation, call it with this proposalId for terminal approval and automatic restart.',
  }
}

/** Read a coded throw, or report it as an unexplained failure with its text. */
function tapOrFail(error: unknown): ToolCreatorErrorTap {
  const tapped = toolCreatorErrorTap(error)
  if (tapped !== undefined) return tapped
  return {
    code: 'tool_creator_failed',
    message: error instanceof Error ? error.message : String(error),
  }
}

/** Re-raise a tap as this package's error, keeping the code, the issues and the cause. */
function raised(tapped: ToolCreatorErrorTap, cause: unknown): ToolCreatorError {
  const errorOptions = {
    ...(tapped.issues === undefined ? {} : { issues: tapped.issues }),
    cause,
  }
  return tapped.code === 'tool_creator_unavailable'
    ? new ToolCreatorUnavailableError(tapped.message, errorOptions)
    : new ToolCreatorError(tapped.code, tapped.message, errorOptions)
}

function invalid(message: string): ToolCreatorError {
  return new ToolCreatorError('invalid_request', message)
}

function isRecord(value: Json): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonValue(value: unknown): value is Json {
  if (value === null) return true
  switch (typeof value) {
    case 'boolean':
    case 'number':
    case 'string':
      return true
    case 'object':
      return Array.isArray(value)
        ? value.every(isJsonValue)
        : Object.values(value).every(isJsonValue)
    default:
      return false
  }
}
