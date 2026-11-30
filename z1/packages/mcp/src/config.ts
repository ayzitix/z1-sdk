/**
 * `mcp.json`: where a server is written down, and what the file may say.
 *
 * Two files, merged by server name — `$XDG_CONFIG_HOME/z1/mcp.json` (else
 * `~/.config/z1/mcp.json`) and `<workspace>/mcp.json`. The workspace file may
 * start commands, which is the `modulesPath` case in `bootstrap/src/config.ts`,
 * so it is read only when the directory is trusted (`Z1_TRUST_CONFIG=1`);
 * untrusted it is *skipped*, not refused, and says so exactly once.
 *
 * The file is read once per process, like `z1.config.json`. There is no hot
 * reload: a model that writes an `mcp.json` mid-session cannot get a command
 * executed in that same session, which is the point.
 *
 * Every refusal is one line, prefixed `mcp: `, naming the file, the server and
 * the field, because every caller prints it as one line and a repo owner needs
 * to find it with a grep.
 *
 * Unknown keys anywhere are refused. A key the host silently ignores is a
 * setting the author believes is in force.
 *
 * @module @z1/mcp/config
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'

import { McpConfigError, messageOf } from './errors.ts'

/** The only `schemaVersion` this client understands. */
export const MCP_CONFIG_SCHEMA_VERSION = 1

/** A server name is the middle segment of `mcp.<server>.<tool>`, so no dot. */
export const MCP_SERVER_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/

/** `startMs` and `listMs` are handshake-shaped waits, not work budgets. */
export const MCP_MAX_START_MS = 60_000
export const MCP_MAX_LIST_MS = 60_000

/**
 * A `tools/call` deadline.
 *
 * Deliberately below `z1.tool.call`'s 300 000 ms node budget: the tool reports
 * its own timeout instead of the node failing, and 240 s leaves a minute for
 * the rest of the node (a second call, a `z1.ctx.clip` spill).
 */
export const MCP_MAX_CALL_TIMEOUT_MS = 240_000

/** How many extra names a config file may copy out of the host environment. */
export const MCP_MAX_ENV_ALLOW = 32

/** The defaults every server starts from. */
export const MCP_DEFAULT_TIMEOUTS: McpTimeouts = { startMs: 10_000, listMs: 10_000, callMs: 60_000 }

/**
 * Headers the transport owns.
 *
 * A config file that sets one of these would be describing a protocol detail
 * the client must control — a wrong `mcp-protocol-version` is a server that
 * silently answers nothing.
 */
export const MCP_HOST_OWNED_HEADERS: readonly string[] = [
  'content-type',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
]

/** The top-level keys a file may carry. */
const CONFIG_KEYS = ['schemaVersion', 'defaults', 'servers'] as const
/** The keys a server entry may carry. */
const SERVER_KEYS = [
  'type',
  'command',
  'args',
  'cwd',
  'env',
  'envAllow',
  'url',
  'headers',
  'disabled',
  'timeouts',
  'approval',
  'lifecycle',
] as const
/** The keys `defaults` may carry. */
const DEFAULT_KEYS = ['timeouts', 'approval', 'lifecycle'] as const
/** The keys a `timeouts` block may carry. */
const TIMEOUT_KEYS = ['startMs', 'listMs', 'callMs'] as const

export interface McpTimeouts {
  readonly startMs: number
  readonly listMs: number
  readonly callMs: number
}

/** Whether a call needs a person (§E.2). */
export type McpApproval = 'annotations' | 'always' | 'never'

/** When a child stops: with the session, or with the last run that used it. */
export type McpLifecycle = 'session' | 'run'

/** One place a config could come from, and whether it was read. */
export interface McpConfigFile {
  readonly kind: 'file' | 'user' | 'workspace'
  readonly path: string
  /** False when the file is absent, or was skipped because it is untrusted. */
  readonly read: boolean
  /** The one line that explains a skipped file. */
  readonly note?: string
}

/** One configured server, fully resolved except for `${env:…}` and the cwd check. */
export interface McpServerSpec {
  readonly name: string
  readonly type: 'stdio' | 'http'
  readonly command?: string
  readonly args: readonly string[]
  /** Absolute. `cwd: "."` in the file means the workspace. */
  readonly cwd: string
  /** Values **added to** the inherited allow-list. `${env:NAME}` resolved at spawn. */
  readonly env: Readonly<Record<string, string>>
  /** Extra inherited **names**, never values. */
  readonly envAllow: readonly string[]
  readonly url?: string
  /** Sent on every request; `${env:NAME}` resolved when it is sent. */
  readonly headers: Readonly<Record<string, string>>
  readonly disabled: boolean
  readonly timeouts: McpTimeouts
  readonly approval: McpApproval
  readonly lifecycle: McpLifecycle
  /** Where this entry came from, so `z1 mcp list` can print the winning file. */
  readonly source: McpConfigFile
}

/** The whole resolved configuration, plus what was read to build it. */
export interface McpConfig {
  /** Keyed by server name; iteration order is the order the name sorted in. */
  readonly servers: ReadonlyMap<string, McpServerSpec>
  readonly files: readonly McpConfigFile[]
  /** One-line notes the caller prints once, e.g. the untrusted-workspace line. */
  readonly warnings: readonly string[]
  readonly workspace: string
}

export interface LoadMcpConfigOptions {
  /** The workspace; a relative `cwd` and a relative `Z1_MCP_FILE` resolve here. */
  workspace: string
  env?: Record<string, string | undefined>
  /** Replaces both files: the whole config, no merge (`--mcp-file`, `Z1_MCP_FILE`). */
  file?: string
  /** Trust the workspace file. Defaults to `Z1_TRUST_CONFIG=1`. */
  trustFile?: boolean
}

export interface ReadMcpDocumentOptions {
  /** The file: read when `text` is absent, and named in every message either way. */
  path?: string
  /** The document itself — the bytes a caller is about to write. */
  text?: string
  /** A relative `cwd` resolves here; defaults to the document's own directory. */
  workspace?: string
}

/** One validated document, in the shape `z1 mcp add` can act on before writing. */
export interface McpDocument {
  /** Absolute when a path was given; `<text>` for a document that has no file yet. */
  readonly path: string
  /** Keyed by name, sorted the way {@link loadMcpConfig} sorts them. */
  readonly servers: ReadonlyMap<string, McpServerSpec>
  /**
   * The one-line notes the loader would print for the same document.
   *
   * Today that is the absent-file note `z1 mcp add` needs when it is about to
   * create `~/.config/z1/mcp.json`; the untrusted-workspace line is not here
   * because it is a fact about two files, not about one document.
   */
  readonly warnings: readonly string[]
}

/**
 * Validate one `mcp.json` document, without loading a config for a process.
 *
 * This exists for exactly one caller shape: a command that is about to **write**
 * the file (`z1 mcp add`, §F.2). `@z1/hooks` exports `readHooksDocument` for the
 * same reason — a value that would not pass the loader must never land in a file
 * the user will then have to debug from a runtime that refuses to start. The
 * rules are the loader's own (`parseServerDocument`), not a second copy of them,
 * so a document accepted here is a document {@link loadMcpConfig} accepts.
 *
 * Errors are `McpConfigError`, one line, naming the file, the server and the
 * field; a document that is fine returns the servers plus the loader's notes.
 */
export function readMcpDocument(options: ReadMcpDocumentOptions): McpDocument {
  if (options.path === undefined && options.text === undefined) {
    throw new McpConfigError('mcp: a document needs a path, or its text')
  }
  const path = options.path === undefined ? '<text>' : resolve(options.path)
  const base = options.workspace ?? (options.path === undefined ? '.' : dirname(path))
  const workspace = resolve(base)
  const placement: McpConfigFile = { kind: 'file', path, read: true }

  if (options.text !== undefined) {
    const servers = parseServerDocument(placement, options.text, workspace)
    return { path, servers: byName(servers), warnings: [] }
  }
  if (!existsSync(path)) {
    // Not an error: `z1 mcp add` creates the file it validates, and the loader
    // has always treated an absent file as an empty one.
    return {
      path,
      servers: new Map(),
      warnings: [`mcp: "${path}" does not exist yet`],
    }
  }
  return { path, servers: byName(readServerFile(placement, workspace)), warnings: [] }
}

/** `$XDG_CONFIG_HOME/z1/mcp.json`, else `~/.config/z1/mcp.json`. */
export function mcpUserConfigPath(env: Record<string, string | undefined> = process.env): string {
  const xdg = env['XDG_CONFIG_HOME']?.trim()
  const base = xdg === undefined || xdg === '' ? resolve(homedir(), '.config') : resolve(xdg)
  return resolve(base, 'z1', 'mcp.json')
}

/** The workspace file, trusted or not. */
export function mcpWorkspaceConfigPath(workspace: string): string {
  return resolve(workspace, 'mcp.json')
}

/**
 * Resolve the config for one process.
 *
 * Precedence: `file` > `$Z1_MCP_FILE` > workspace (trusted only) > user. The
 * first two replace the config outright; the last two merge by server name,
 * user first, workspace overrides.
 */
export function loadMcpConfig(options: LoadMcpConfigOptions): McpConfig {
  const workspace = resolve(options.workspace)
  const env = options.env ?? process.env
  const trust = options.trustFile ?? envFlag('Z1_TRUST_CONFIG', env)
  const files: McpConfigFile[] = []
  const warnings: string[] = []

  const explicit = options.file ?? nonEmpty(env['Z1_MCP_FILE'])
  if (explicit !== undefined) {
    const path = resolvePath(explicit, workspace)
    const read = existsSync(path)
    const place: McpConfigFile = { kind: 'file', path, read }
    files.push(place)
    const servers = read ? readServerFile(place, workspace) : []
    return { servers: byName(servers), files, warnings, workspace }
  }

  const userPath = mcpUserConfigPath(env)
  const workspacePath = mcpWorkspaceConfigPath(workspace)

  const userRead = existsSync(userPath)
  const userPlace: McpConfigFile = { kind: 'user', path: userPath, read: userRead }
  files.push(userPlace)
  const fromUser = userRead ? readServerFile(userPlace, workspace) : []

  const merged = new Map<string, McpServerSpec>()
  for (const spec of fromUser) merged.set(spec.name, spec)

  if (trust) {
    const workspaceRead = existsSync(workspacePath)
    const workspacePlace: McpConfigFile = { kind: 'workspace', path: workspacePath, read: workspaceRead }
    files.push(workspacePlace)
    if (workspaceRead) {
      for (const spec of readServerFile(workspacePlace, workspace)) merged.set(spec.name, spec)
    }
  } else {
    const shown = `./${relativeName(workspace, workspacePath)}`
    const note =
      `mcp: ${shown} ignored: a workspace file may start commands; ` +
      `set Z1_TRUST_CONFIG=1 to trust this directory`
    files.push({ kind: 'workspace', path: workspacePath, read: false, note })
    warnings.push(note)
  }

  return { servers: byName([...merged.values()]), files, warnings, workspace }
}

/** `${env:NAME}` — the only interpolation a config file has. */
export const MCP_ENV_REFERENCE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g

/** True when `value` still carries a `${env:…}` reference. */
export function hasEnvReference(value: string): boolean {
  MCP_ENV_REFERENCE.lastIndex = 0
  return MCP_ENV_REFERENCE.test(value)
}

/**
 * Expand every `${env:NAME}` in `value`.
 *
 * A missing variable is a **start** error, never an empty string: an empty
 * `Authorization` header is a 401 the user has to decode back into a typo.
 */
export function interpolateEnv(
  value: string,
  env: Record<string, string | undefined>,
  where: { server: string; field: string },
): string {
  return value.replace(MCP_ENV_REFERENCE, (_match, name: string) => {
    const resolved = env[name]
    if (resolved === undefined) {
      throw new McpConfigError(
        `mcp: server "${where.server}" needs ${name}, which is not set (${where.field})`,
      )
    }
    return resolved
  })
}

// --- reading ---------------------------------------------------------------

/**
 * One document, read from disk.
 *
 * The read is separate from the parse so {@link readMcpDocument} can validate
 * bytes `z1 mcp add` is about to write with the exact rules a later run will
 * apply to the file those bytes land in.
 */
function readServerFile(file: McpConfigFile, workspace: string): readonly McpServerSpec[] {
  const path = file.path
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new McpConfigError(`mcp: "${path}" could not be read: ${messageOf(error)}`, { file: path })
  }
  return parseServerDocument(file, text, workspace)
}

/** The document itself: JSON, `schemaVersion`, unknown keys, then every server. */
function parseServerDocument(
  placement: McpConfigFile,
  text: string,
  workspace: string,
): readonly McpServerSpec[] {
  const path = placement.path
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch (error) {
    throw new McpConfigError(`mcp: "${path}" is not valid JSON: ${messageOf(error)}`, { file: path })
  }
  if (!isRecord(raw)) {
    throw new McpConfigError(`mcp: "${path}" must be a JSON object`, { file: path })
  }
  refuseUnknownKeys(path, undefined, raw, CONFIG_KEYS)

  const schemaVersion = raw['schemaVersion']
  if (schemaVersion !== MCP_CONFIG_SCHEMA_VERSION) {
    throw new McpConfigError(
      `mcp: "${path}": schemaVersion must be ${String(MCP_CONFIG_SCHEMA_VERSION)}`,
      { file: path },
    )
  }

  const defaults = readDefaults(path, raw['defaults'])

  const serversRaw = raw['servers']
  if (serversRaw === undefined) {
    throw new McpConfigError(
      `mcp: "${path}" has no "servers"; a config file is {"schemaVersion": 1, "servers": {}}`,
      { file: path },
    )
  }
  if (!isRecord(serversRaw)) {
    throw new McpConfigError(`mcp: "${path}": servers must be an object keyed by server name`, {
      file: path,
    })
  }

  return Object.entries(serversRaw).map(([name, entry]) =>
    readServer(placement, name, entry, workspace, defaults),
  )
}

interface Defaults {
  readonly timeouts: Partial<McpTimeouts>
  readonly approval: McpApproval | undefined
  readonly lifecycle: McpLifecycle | undefined
}

const NO_DEFAULTS: Defaults = { timeouts: {}, approval: undefined, lifecycle: undefined }

function readDefaults(path: string, value: unknown): Defaults {
  if (value === undefined) return NO_DEFAULTS
  if (!isRecord(value)) {
    throw new McpConfigError(`mcp: "${path}": defaults must be an object`, { file: path })
  }
  refuseUnknownKeys(path, 'defaults', value, DEFAULT_KEYS)
  const timeouts =
    value['timeouts'] === undefined
      ? {}
      : readTimeouts(path, 'defaults.timeouts', value['timeouts'], {
          ...MCP_DEFAULT_TIMEOUTS,
        })
  const approval = value['approval'] === undefined ? undefined : readApproval(path, 'defaults', value['approval'])
  const lifecycle =
    value['lifecycle'] === undefined ? undefined : readLifecycle(path, 'defaults', value['lifecycle'])
  return { timeouts, approval, lifecycle }
}

function readServer(
  file: McpConfigFile,
  name: string,
  value: unknown,
  workspace: string,
  defaults: Defaults,
): McpServerSpec {
  const path = file.path
  if (!MCP_SERVER_NAME_PATTERN.test(name)) {
    throw new McpConfigError(
      `mcp: "${path}": server "${name}" has an invalid name; a server name is a lower-case ` +
        `letter, then letters, digits, "-" or "_", at most 32 characters`,
      { file: path },
    )
  }
  if (!isRecord(value)) {
    throw new McpConfigError(`mcp: "${path}": server "${name}" must be an object`, { file: path })
  }
  refuseUnknownKeys(path, `server "${name}"`, value, SERVER_KEYS)

  const type = value['type']
  if (type === 'sse') {
    throw new McpConfigError(
      `mcp: "${path}": server "${name}" type "sse" is not supported; use "http" (Streamable HTTP)`,
      { file: path },
    )
  }
  if (type !== 'stdio' && type !== 'http') {
    throw new McpConfigError(
      `mcp: "${path}": server "${name}".type must be "stdio" or "http"`,
      { file: path },
    )
  }

  const stdioOnly = ['command', 'args', 'cwd', 'env', 'envAllow'] as const
  const httpOnly = ['url', 'headers'] as const
  if (type === 'http') {
    for (const key of stdioOnly) {
      if (value[key] === undefined) continue
      throw new McpConfigError(
        `mcp: "${path}": server "${name}" is http and has "${key}"; a server is stdio or http, not both`,
        { file: path },
      )
    }
  } else {
    for (const key of httpOnly) {
      if (value[key] === undefined) continue
      throw new McpConfigError(
        `mcp: "${path}": server "${name}" is stdio and has "${key}"; a server is stdio or http, not both`,
        { file: path },
      )
    }
  }

  const spec: {
    -readonly [K in keyof McpServerSpec]: McpServerSpec[K]
  } = {
    name,
    type,
    args: [],
    cwd: workspace,
    env: {},
    envAllow: [],
    headers: {},
    disabled: false,
    timeouts: { ...MCP_DEFAULT_TIMEOUTS, ...defaults.timeouts },
    approval: defaults.approval ?? 'annotations',
    lifecycle: defaults.lifecycle ?? 'session',
    source: file,
  }

  if (type === 'stdio') {
    const command = value['command']
    if (typeof command !== 'string' || command.trim() === '') {
      throw new McpConfigError(
        `mcp: "${path}": server "${name}".command is required for a stdio server`,
        { file: path },
      )
    }
    spec.command = command
    spec.args = readStringArray(path, `server "${name}".args`, value['args'], [])
    const cwd = value['cwd']
    if (cwd !== undefined) {
      if (typeof cwd !== 'string' || cwd === '') {
        throw new McpConfigError(`mcp: "${path}": server "${name}".cwd must be a non-empty string`, {
          file: path,
        })
      }
      spec.cwd = resolvePath(cwd, workspace)
    }
    spec.env = readStringMap(path, `server "${name}".env`, value['env'])
    spec.envAllow = readEnvAllow(path, name, value['envAllow'])
  } else {
    const url = value['url']
    if (!isAbsoluteHttpUrl(url)) {
      throw new McpConfigError(
        `mcp: "${path}": server "${name}".url must be an absolute http or https URL`,
        { file: path },
      )
    }
    // A fragment is never sent, so a token after `#` is a 401 the user would have
    // to decode back into a config mistake. Refused at load, where the fix is
    // written next to the wrong value; §A.5's one line is the whole message.
    if (new URL(url).hash !== '') {
      throw new McpConfigError(
        `mcp: "${path}": server "${name}".url must not carry a fragment; everything from "#" ` +
          `onwards is never sent to the server`,
        { file: path },
      )
    }
    spec.url = url
    spec.headers = readHeaders(path, name, value['headers'])
  }

  const disabled = value['disabled']
  if (disabled !== undefined) {
    if (typeof disabled !== 'boolean') {
      throw new McpConfigError(`mcp: "${path}": server "${name}".disabled must be a boolean`, {
        file: path,
      })
    }
    spec.disabled = disabled
  }

  if (value['timeouts'] !== undefined) {
    spec.timeouts = readTimeouts(path, `server "${name}".timeouts`, value['timeouts'], spec.timeouts)
  }
  if (value['approval'] !== undefined) {
    spec.approval = readApproval(path, `server "${name}"`, value['approval'])
  }
  if (value['lifecycle'] !== undefined) {
    spec.lifecycle = readLifecycle(path, `server "${name}"`, value['lifecycle'])
  }
  return spec
}

function readTimeouts(
  path: string,
  label: string,
  value: unknown,
  base: Partial<McpTimeouts>,
): McpTimeouts {
  if (!isRecord(value)) {
    throw new McpConfigError(`mcp: "${path}": ${label} must be an object`, { file: path })
  }
  refuseUnknownKeys(path, label, value, TIMEOUT_KEYS)
  const limits = { startMs: MCP_MAX_START_MS, listMs: MCP_MAX_LIST_MS, callMs: MCP_MAX_CALL_TIMEOUT_MS }
  const resolved: { startMs?: number; listMs?: number; callMs?: number } = { ...base }
  for (const key of TIMEOUT_KEYS) {
    const raw = value[key]
    if (raw === undefined) continue
    const maximum = limits[key]
    if (!Number.isInteger(raw) || (raw as number) < 1 || (raw as number) > maximum) {
      throw new McpConfigError(
        `mcp: "${path}": ${label}.${key} must be an integer between 1 and ${String(maximum)}`,
        { file: path },
      )
    }
    resolved[key] = raw as number
  }
  return { ...MCP_DEFAULT_TIMEOUTS, ...resolved }
}

function readApproval(path: string, label: string, value: unknown): McpApproval {
  if (value === 'annotations' || value === 'always' || value === 'never') return value
  throw new McpConfigError(
    `mcp: "${path}": ${label}.approval must be "annotations", "always" or "never"`,
    { file: path },
  )
}

function readLifecycle(path: string, label: string, value: unknown): McpLifecycle {
  if (value === 'session' || value === 'run') return value
  throw new McpConfigError(`mcp: "${path}": ${label}.lifecycle must be "session" or "run"`, {
    file: path,
  })
}

function readEnvAllow(path: string, name: string, value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new McpConfigError(`mcp: "${path}": server "${name}".envAllow must be an array of names`, {
      file: path,
    })
  }
  if (value.length > MCP_MAX_ENV_ALLOW) {
    throw new McpConfigError(
      `mcp: "${path}": server "${name}".envAllow must have at most ${String(MCP_MAX_ENV_ALLOW)} entries, got ${String(value.length)}`,
      { file: path },
    )
  }
  const names: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry)) {
      throw new McpConfigError(
        `mcp: "${path}": server "${name}".envAllow must list variable names, got ${JSON.stringify(entry)}`,
        { file: path },
      )
    }
    names.push(entry)
  }
  return names
}

function readHeaders(path: string, name: string, value: unknown): Readonly<Record<string, string>> {
  const headers = readStringMap(path, `server "${name}".headers`, value)
  for (const [key, headerValue] of Object.entries(headers)) {
    if (MCP_HOST_OWNED_HEADERS.includes(key.toLowerCase())) {
      throw new McpConfigError(
        `mcp: "${path}": server "${name}".headers.${key} is set by z1; remove it`,
        { file: path },
      )
    }
    if (headerValue.trim() === '') {
      throw new McpConfigError(
        `mcp: "${path}": server "${name}".headers.${key} must be a non-empty string`,
        { file: path },
      )
    }
  }
  return headers
}

function readStringMap(
  path: string,
  label: string,
  value: unknown,
): Readonly<Record<string, string>> {
  if (value === undefined) return {}
  if (!isRecord(value)) {
    throw new McpConfigError(`mcp: "${path}": ${label} must be an object of string values`, {
      file: path,
    })
  }
  const copy: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      // `headers.Authorization` reads better than `headers` plus a key: it is
      // the key the author wrote, so the fix is obvious.
      throw new McpConfigError(`mcp: "${path}": ${label}.${key} must be a string`, { file: path })
    }
    copy[key] = entry
  }
  return copy
}

function readStringArray(
  path: string,
  label: string,
  value: unknown,
  fallback: readonly string[],
): readonly string[] {
  if (value === undefined) return fallback
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new McpConfigError(`mcp: "${path}": ${label} must be an array of strings`, { file: path })
  }
  return [...(value as string[])]
}

function refuseUnknownKeys(
  path: string,
  label: string | undefined,
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (expected.includes(key)) continue
    const where = label === undefined ? `mcp: "${path}"` : `mcp: "${path}": ${label}`
    throw new McpConfigError(
      `${where} has unknown key "${key}"; expected ${expected.join(', ')}`,
      { file: path },
    )
  }
}

// --- small helpers ---------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value.trim()
}

function isAbsoluteHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** `~/x` expands; everything relative joins the workspace; absolute is as given. */
export function resolvePath(value: string, workspace: string): string {
  if (value === '~') return resolve(homedir())
  if (value.startsWith('~/') || value.startsWith('~\\')) return resolve(homedir(), value.slice(2))
  return isAbsolute(value) ? resolve(value) : resolve(workspace, value)
}

/** `mcp.json` for `<workspace>/mcp.json`, for the one line a person reads. */
function relativeName(workspace: string, path: string): string {
  const prefix = workspace.endsWith('\\') || workspace.endsWith('/') ? workspace : `${workspace}/`
  const normalised = path.replaceAll('\\', '/')
  const base = prefix.replaceAll('\\', '/')
  return normalised.startsWith(base) ? normalised.slice(base.length) : normalised
}

/** `1`/`true` mean trusted; anything else means the directory is not. */
function envFlag(name: string, env: Record<string, string | undefined>): boolean {
  const raw = env[name]?.trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

/** Sorted by name: `list()`, `status()` and the prompt then agree on order. */
function byName(servers: readonly McpServerSpec[]): ReadonlyMap<string, McpServerSpec> {
  const sorted = [...servers].sort((left, right) => left.name.localeCompare(right.name))
  return new Map(sorted.map((spec) => [spec.name, spec]))
}
