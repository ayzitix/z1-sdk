/**
 * The supervisor: one child per server, for the life of the process.
 *
 * It is created once per `Runtime`, next to (and independent of)
 * `ModuleRuntime`, and it owns everything a per-run decorator must not: the
 * spawn, the catalog cache, the idle stop, the restart with capped backoff, and
 * the shutdown. A run only ever sees a `ToolService` over it, so two runs share
 * one child and a turn's inventory probe costs no round trips.
 *
 * Four decisions, each of which fixes a failure mode:
 *
 * - **Nothing spawns at construction.** A child starts at the first `list()` or
 *   `call()` that needs it, so five configured servers are not five resident
 *   Node processes for a session that used one of them once. After
 *   `idleMs` (5 min) a child is stopped and the catalog is kept.
 * - **A dead server never fails a run.** The call rejects, `z1.tool.call` turns
 *   it into a tool result, the catalog is marked dirty, and the next call
 *   restarts the child — unless the backoff window is open, in which case the
 *   call fails fast with the remaining seconds instead of blocking a turn 30 s
 *   on a server known to be dying.
 * - **A successful start is not proof.** Only a successful `tools/call` resets
 *   the failure counter; a server that spawns and dies on its first call is
 *   exactly the case the counter exists for.
 * - **Killing is the host's job.** `dispose()` closes stdin, then SIGTERMs the
 *   group, then SIGKILLs; the process-exit reaper is the safety net for a host
 *   that never got that far.
 *
 * @module @z1/mcp/servers
 */

import type { Json } from '@z1/node'
import { installRunProcessExitReaper } from '@z1/node-host'
import type { ArtifactService, ToolService } from '@z1/runtime'

import { buildCatalog, type McpCatalog, type SkippedTool } from './catalog.ts'
import type { McpApproval, McpConfig, McpLifecycle, McpServerSpec, McpTimeouts } from './config.ts'
import { McpConfigError, McpError, messageOf } from './errors.ts'
import { silentMcpLog, type McpLog } from './log.ts'
import { mapToolResult } from './result.ts'
import { createMcpToolService, type McpCallRequest, type McpServiceInput, type McpToolSource } from './service.ts'
import { McpSession } from './session.ts'

/** Five consecutive failures and the server is left alone. */
export const MAX_FAILURES = 5

/** 1 s, 2 s, 4 s, 8 s, 16 s, 30 s, 30 s… */
export const BASE_BACKOFF_MS = 1_000
export const MAX_BACKOFF_MS = 30_000

/** How long an unused child stays alive. `Z1_MCP_IDLE_MS` overrides it. */
export const DEFAULT_IDLE_MS = 300_000

/** Pagination caps: stop, keep what was read, and say so in `status`. */
export const MAX_CATALOG_PAGES = 10
export const MAX_CATALOG_TOOLS = 1_000

/** How the child's life is tied to runs. */
export type McpServerState = 'stopped' | 'starting' | 'ready' | 'failed'

/** Everything `z1 mcp status` and the startup line need, without spawning. */
export interface McpServerStatus {
  readonly name: string
  readonly type: 'stdio' | 'http'
  readonly enabled: boolean
  readonly source: { readonly kind: 'file' | 'user' | 'workspace'; readonly path: string }
  readonly state: McpServerState
  /** The live child's pid, when one is running. */
  readonly pid: number | undefined
  readonly failures: number
  readonly nextAttemptAt: number | undefined
  readonly lastError: string | undefined
  /** How many times a child was spawned in this process. */
  readonly spawns: number
  readonly approval: McpApproval
  readonly lifecycle: McpLifecycle
  readonly timeouts: McpTimeouts
  readonly command: string | undefined
  readonly args: readonly string[]
  readonly cwd: string
  readonly url: string | undefined
  /** Interpolated `env` **names** only: a value is never repeated. */
  readonly envNames: readonly string[]
  readonly envAllow: readonly string[]
  readonly headerNames: readonly string[]
  readonly protocolVersion: string | undefined
  readonly serverInfo: { readonly name: string; readonly version: string } | undefined
  readonly tools: number
  readonly readOnlyTools: number
  readonly catalogFetchedAt: number | undefined
  readonly catalogPages: number | undefined
  readonly notes: readonly string[]
  readonly skipped: readonly SkippedTool[]
  readonly runs: readonly string[]
  readonly stderr: { readonly retained: number; readonly dropped: number }
}

/** One server's answer to an explicit probe. */
export interface McpProbeResult {
  readonly name: string
  readonly ok: boolean
  readonly durationMs: number
  /** True when the server is `disabled` and was never started. */
  readonly disabled?: boolean
  readonly protocolVersion?: string
  readonly serverInfo?: { readonly name: string; readonly version: string }
  readonly tools?: number
  readonly readOnly?: number
  readonly skipped?: readonly SkippedTool[]
  readonly error?: string
}

/**
 * The process-wide supervisor.
 *
 * `toolService` is the only part a run sees; the rest is for the host: the
 * startup line, `z1 mcp status`, and `close()`.
 */
export interface McpServers {
  readonly config: McpConfig
  statuses(): readonly McpServerStatus[]
  probe(name?: string): Promise<readonly McpProbeResult[]>
  toolService(input: McpServiceInput): ToolService
  /**
   * Record a live run, or drop one that was disposed.
   *
   * Called from `beginRun` (and from `RunHandle.dispose()` with `mode: 'end'`),
   * so a `lifecycle: "run"` server knows when its last owner is gone. It re-reads
   * nothing: the config was read once.
   */
  reconcile(runId: string | undefined, mode?: 'begin' | 'end'): void
  dispose(): Promise<void>
}

/** The supervisor plus the two accessors the decorator needs. */
export interface McpSupervisor extends McpServers, McpToolSource {
  /** Spawn nothing; the catalog as the last `tools/list` left it. */
  cachedCatalog(server: string): McpCatalog | undefined
  /** Spawn on first use. `undefined` when the server cannot be reached now. */
  catalog(server: string): Promise<McpCatalog | undefined>
  /** Route one call. Throws `McpError`, always with a message a model can use. */
  call(request: McpCallRequest): Promise<Json>
}

export interface McpServersOptions {
  readonly config: McpConfig
  /** Used when a call or a probe arrives without a run's own store. */
  readonly artifacts?: ArtifactService
  readonly log?: McpLog
  /** Host environment for `${env:NAME}` and `envAllow`. */
  readonly env?: Record<string, string | undefined>
  readonly platform?: NodeJS.Platform
  /** Idle stop. `Z1_MCP_IDLE_MS` overrides; `0` disables it. */
  readonly idleMs?: number
  /** Injected clock, so a backoff is testable without waiting 30 s. */
  readonly now?: () => number
}

interface ServerRecord {
  readonly spec: McpServerSpec
  state: McpServerState
  session: McpSession | undefined
  starting: Promise<McpSession | undefined> | undefined
  catalog: McpCatalog | undefined
  catalogDirty: boolean
  failures: number
  nextAttemptAt: number
  lastError: string | undefined
  spawns: number
  runs: Set<string>
  idleTimer: NodeJS.Timeout | undefined
  /** Block types this server sent that had no mapping; warned once each. */
  warnedTypes: Set<string>
}

/**
 * Build the supervisor for one process.
 *
 * No child is spawned here: `createRuntime` builds this and returns, and the
 * first `list()` (the console's startup inventory) is what starts anything.
 */
export function createMcpServers(options: McpServersOptions): McpSupervisor {
  const log = options.log ?? silentMcpLog
  const config = options.config
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const now = options.now ?? (() => Date.now())
  const idleMs = options.idleMs ?? idleFromEnv(env)
  const records = new Map<string, ServerRecord>()
  for (const [name, spec] of config.servers) {
    records.set(name, {
      spec,
      state: 'stopped',
      session: undefined,
      starting: undefined,
      catalog: undefined,
      catalogDirty: false,
      failures: 0,
      nextAttemptAt: 0,
      lastError: undefined,
      spawns: 0,
      runs: new Set(),
      idleTimer: undefined,
      warnedTypes: new Set(),
    })
  }

  // A child of this process must not outlive it: the reaper is the safety net
  // for a host that crashes or a one-shot CLI that never calls `close()`.
  installRunProcessExitReaper()

  /** Runs `beginRun` registered and no `dispose()` has dropped. */
  const liveRuns = new Set<string>()
  /** Runs already seen, so a first turn after a restart re-lists. */
  const knownRuns = new Set<string>()
  /** Stops started by `reconcile`; `dispose()` waits for them. */
  const pendingStops = new Set<Promise<void>>()
  let disposed = false
  let disposing: Promise<void> | undefined

  // --- state helpers -------------------------------------------------------

  function requireRecord(server: string): ServerRecord {
    const found = records.get(server)
    if (found === undefined) {
      throw new McpError('E_UNKNOWN_TOOL', `unknown MCP server "${server}"`, { server })
    }
    return found
  }

  function disabledError(entry: ServerRecord): McpError {
    return new McpError(
      'E_DISABLED',
      `mcp: server "${entry.spec.name}" is disabled in ${entry.spec.source.path}; ` +
        `enable it with "z1 mcp add ${entry.spec.name} --enabled"`,
      { server: entry.spec.name },
    )
  }

  function gaveUpError(entry: ServerRecord): McpError {
    const last = entry.lastError ?? 'no error was recorded'
    return new McpError(
      'E_GAVE_UP',
      `server "${entry.spec.name}" failed ${String(entry.failures)} times in a row and was not ` +
        `restarted. last error: ${last} Fix the server, then run "z1 mcp test ${entry.spec.name}"`,
      { server: entry.spec.name },
    )
  }

  function restartingError(entry: ServerRecord, remainingMs: number): McpError {
    const seconds = Math.max(1, Math.ceil(remainingMs / 1_000))
    return new McpError(
      'E_RESTARTING',
      `server "${entry.spec.name}" is restarting after ${String(entry.failures)} failed ` +
        `start${entry.failures === 1 ? '' : 's'} (next attempt in ${String(seconds)} s)`,
      { server: entry.spec.name },
    )
  }

  /** Count one failure and open the backoff window (§D.3). */
  function fail(entry: ServerRecord): void {
    entry.failures += 1
    const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (entry.failures - 1))
    entry.nextAttemptAt = now() + delay
    // Failed either way: inside the window the server is not usable, and at five
    // there is no timer and no retry at all — only a new process or
    // `z1 mcp test` resets the counter.
    entry.state = 'failed'
  }

  function clearIdle(entry: ServerRecord): void {
    if (entry.idleTimer === undefined) return
    clearTimeout(entry.idleTimer)
    entry.idleTimer = undefined
  }

  /** Restart the idle clock. Called on every request, never on construction. */
  function touch(entry: ServerRecord): void {
    clearIdle(entry)
    if (idleMs <= 0 || disposed) return
    const timer = setTimeout(() => {
      entry.idleTimer = undefined
      void stop(entry)
    }, idleMs)
    timer.unref?.()
    entry.idleTimer = timer
  }

  /** Stop the child and keep the catalog. Idempotent. */
  async function stop(entry: ServerRecord): Promise<void> {
    clearIdle(entry)
    const session = entry.session
    entry.session = undefined
    if (session !== undefined) await session.close()
    if (entry.state === 'ready' || entry.state === 'starting') entry.state = 'stopped'
  }

  // --- connecting ----------------------------------------------------------

  /**
   * The live session, spawning when allowed.
   *
   * `purpose: 'list'` answers `undefined` instead of throwing: an inventory
   * probe must never fail a run, and a server in backoff still has its retained
   * catalog. `purpose: 'call'` throws, because a model asked for a tool and has
   * to be told why it could not run.
   */
  async function connect(
    entry: ServerRecord,
    purpose: 'list' | 'call',
  ): Promise<McpSession | undefined> {
    if (disposed) {
      if (purpose === 'list') return undefined
      throw new McpError('E_SHUTDOWN', `mcp: server "${entry.spec.name}" is not running`, {
        server: entry.spec.name,
      })
    }
    if (entry.spec.disabled) {
      if (purpose === 'list') return undefined
      throw disabledError(entry)
    }
    if (entry.session !== undefined && !entry.session.closed) {
      touch(entry)
      return entry.session
    }
    // Two concurrent calls on a cold server await one spawn, never two.
    if (entry.starting !== undefined) return await entry.starting

    if (entry.failures >= MAX_FAILURES) {
      if (purpose === 'list') return undefined
      throw gaveUpError(entry)
    }
    const remaining = entry.nextAttemptAt - now()
    if (remaining > 0) {
      if (purpose === 'list') return undefined
      throw restartingError(entry, remaining)
    }

    const attempt = start(entry)
    entry.starting = attempt
    try {
      return await attempt
    } finally {
      if (entry.starting === attempt) entry.starting = undefined
    }
  }

  async function start(entry: ServerRecord): Promise<McpSession> {
    entry.state = 'starting'
    entry.spawns += 1
    let current: McpSession | undefined
    try {
      const session = await McpSession.open({
        spec: entry.spec,
        log,
        env,
        platform,
        onToolsChanged: () => {
          entry.catalogDirty = true
        },
        onClosed: (reason, message) => {
          closed(entry, current, reason, message)
        },
      })
      current = session
      if (disposed) {
        // `close()` landed while this server was starting: the child must not
        // outlive the runtime that asked for it.
        await session.close()
        throw new McpError('E_SHUTDOWN', `mcp: server "${entry.spec.name}" is not running`, {
          server: entry.spec.name,
        })
      }
      entry.session = session
      entry.state = 'ready'
      entry.catalogDirty = true
      entry.lastError = undefined
      touch(entry)
      return session
    } catch (error) {
      entry.state = 'failed'
      entry.session = undefined
      entry.lastError = messageOf(error)
      // A file mistake is not a crash. An unset `${env:TOKEN}`, a transport this
      // build refuses or a URL the loader would not have accepted is fixed by
      // editing `mcp.json`, and a counter that ends at `E_GAVE_UP` "failed 5
      // times in a row" tells the user their server is broken when their file is.
      // So the attempt is reported and the budget is not spent: every call
      // retries, with the one line that names the real fix.
      if (!isConfigProblem(error)) fail(entry)
      throw error
    }
  }

  /**
   * The connection ended.
   *
   * A connection that dies *after* it was ready is a failure; one that dies
   * during its own start is counted by `start`'s catch, so the same death is
   * never counted twice.
   */
  function closed(
    entry: ServerRecord,
    current: McpSession | undefined,
    reason: 'exit' | 'dispose' | 'shutdown' | 'frame',
    message: string,
  ): void {
    if (current === undefined) return
    if (entry.session !== current) return
    const wasReady = entry.state === 'ready'
    entry.session = undefined
    clearIdle(entry)
    entry.catalogDirty = true
    if (reason === 'exit' || reason === 'frame') {
      entry.lastError = message
      if (wasReady) fail(entry)
      entry.state = 'failed'
      return
    }
    if (wasReady) entry.state = 'stopped'
  }

  // --- catalogs ------------------------------------------------------------

  function cachedCatalog(server: string): McpCatalog | undefined {
    return records.get(server)?.catalog
  }

  async function catalog(server: string): Promise<McpCatalog | undefined> {
    const entry = records.get(server)
    if (entry === undefined) return undefined
    if (entry.spec.disabled) return undefined
    if (entry.catalog !== undefined && !entry.catalogDirty) return entry.catalog

    try {
      const session = await connect(entry, 'list')
      if (session === undefined) return entry.catalog
      const built = await fetchCatalog(entry, session)
      entry.catalog = built
      entry.catalogDirty = false
      return built
    } catch (error) {
      // An inventory probe is not a tool call: it answers with whatever the last
      // good catalog said and reports the reason on `status`. A slow
      // `tools/list` keeps the child (§B.5) rather than killing it.
      entry.lastError = messageOf(error)
      return entry.catalog
    }
  }

  /** `tools/list`, every page, with both caps (§D.2). */
  async function fetchCatalog(entry: ServerRecord, session: McpSession): Promise<McpCatalog> {
    const tools: unknown[] = []
    const notes: string[] = []
    let cursor: string | undefined
    let pages = 0
    for (;;) {
      if (pages >= MAX_CATALOG_PAGES) {
        notes.push(`catalog truncated at ${String(MAX_CATALOG_PAGES)} pages`)
        break
      }
      const page = await session.listPage(cursor)
      pages += 1
      tools.push(...page.tools)
      if (tools.length > MAX_CATALOG_TOOLS) {
        tools.length = MAX_CATALOG_TOOLS
        notes.push(`catalog truncated at ${String(MAX_CATALOG_TOOLS)} tools`)
        break
      }
      if (page.nextCursor === undefined) break
      cursor = page.nextCursor
    }
    const handshake = session.handshake
    return buildCatalog({
      server: entry.spec.name,
      rawTools: tools,
      protocolVersion: handshake.protocolVersion,
      serverInfo: handshake.serverInfo,
      pages,
      notes,
    })
  }

  // --- calling -------------------------------------------------------------

  async function call(request: McpCallRequest): Promise<Json> {
    const entry = requireRecord(request.server)
    const session = await connect(entry, 'call')
    if (session === undefined) {
      throw new McpError('E_EXIT', `mcp: server "${request.server}" is not running`, {
        server: request.server,
      })
    }
    if (request.runId !== undefined) entry.runs.add(request.runId)

    let raw: Record<string, Json>
    try {
      raw = await session.callTool(
        request.raw,
        request.args,
        entry.spec.timeouts.callMs,
        request.publicName,
      )
    } catch (error) {
      entry.lastError = messageOf(error)
      // A call timeout is counted here because the session stops the child with
      // `shutdown`, which the exit handler deliberately does not count. A death
      // or a frame overflow is already counted by the exit handler, so counting
      // it again would double every mid-call failure.
      if (error instanceof McpError && error.code === 'E_CALL_TIMEOUT') fail(entry)
      throw error
    }

    // A successful call is proof the server works end to end — the one thing
    // that resets the counter.
    entry.failures = 0
    entry.nextAttemptAt = 0
    entry.lastError = undefined
    touch(entry)

    const value = await mapToolResult(raw, {
      server: entry.spec.name,
      rawTool: request.raw,
      publicName: request.publicName,
      artifacts: request.artifacts,
      log,
      warnUnknownType: (type) => {
        if (entry.warnedTypes.has(type)) return
        entry.warnedTypes.add(type)
        log('warn', `mcp.${entry.spec.name}: a "${type}" content block has no mapping; kept as bytes`)
      },
    })

    if (raw['isError'] === true) {
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      throw new McpError(
        'E_TOOL',
        `${request.publicName} failed: ${text.length > 600 ? `${text.slice(0, 600)}…` : text}`,
        { server: entry.spec.name, tool: request.publicName },
      )
    }
    return value
  }

  // --- status --------------------------------------------------------------

  function statusOf(entry: ServerRecord): McpServerStatus {
    const cat = entry.catalog
    return {
      name: entry.spec.name,
      type: entry.spec.type,
      enabled: !entry.spec.disabled,
      source: { kind: entry.spec.source.kind, path: entry.spec.source.path },
      state: entry.state,
      pid: entry.session?.pid,
      failures: entry.failures,
      nextAttemptAt: entry.nextAttemptAt > now() ? entry.nextAttemptAt : undefined,
      lastError: entry.lastError,
      spawns: entry.spawns,
      approval: entry.spec.approval,
      lifecycle: entry.spec.lifecycle,
      timeouts: entry.spec.timeouts,
      command: entry.spec.command,
      args: entry.spec.args,
      cwd: entry.spec.cwd,
      url: entry.spec.url,
      envNames: Object.keys(entry.spec.env),
      envAllow: entry.spec.envAllow,
      headerNames: Object.keys(entry.spec.headers),
      protocolVersion: cat?.protocolVersion,
      serverInfo: cat?.serverInfo,
      tools: cat?.tools.length ?? 0,
      readOnlyTools: cat?.tools.filter((tool) => tool.annotations.readOnlyHint === true).length ?? 0,
      catalogFetchedAt: cat?.fetchedAt,
      catalogPages: cat?.pages,
      notes: cat?.notes ?? [],
      skipped: cat?.skipped ?? [],
      runs: [...entry.runs],
      stderr: {
        retained: entry.session?.stderrText.length ?? 0,
        dropped: entry.session?.stderrDropped ?? 0,
      },
    }
  }

  // --- public surface ------------------------------------------------------

  return {
    config,
    cachedCatalog,
    catalog,
    call,

    statuses(): readonly McpServerStatus[] {
      return [...records.values()].map((entry) => statusOf(entry))
    },

    /**
     * Start one server (or all, sequentially) and read its catalog.
     *
     * Sequential on purpose: five servers starting at once is a different load
     * and a different failure, and a diagnostic that changes what it measures is
     * not a diagnostic. A probe is a person's explicit request, so it resets the
     * failure counter and stops the child afterwards.
     */
    async probe(name?: string): Promise<readonly McpProbeResult[]> {
      const names = name === undefined ? [...records.keys()] : [name]
      if (name !== undefined && !records.has(name)) {
        throw new McpError('E_UNKNOWN_TOOL', `unknown MCP server "${name}"`, { server: name })
      }
      const results: McpProbeResult[] = []
      for (const server of names) {
        const entry = requireRecord(server)
        const startedAt = Date.now()
        if (entry.spec.disabled) {
          results.push({ name: server, ok: false, disabled: true, durationMs: 0 })
          continue
        }
        entry.failures = 0
        entry.nextAttemptAt = 0
        await stop(entry)
        entry.catalogDirty = true
        try {
          const session = await connect(entry, 'call')
          if (session === undefined) throw new Error(`mcp: server "${server}" did not start`)
          const built = await fetchCatalog(entry, session)
          entry.catalog = built
          entry.catalogDirty = false
          results.push({
            name: server,
            ok: true,
            durationMs: Date.now() - startedAt,
            protocolVersion: built.protocolVersion,
            serverInfo: built.serverInfo,
            tools: built.tools.length,
            readOnly: built.tools.filter((tool) => tool.annotations.readOnlyHint === true).length,
            skipped: built.skipped,
          })
        } catch (error) {
          results.push({
            name: server,
            ok: false,
            durationMs: Date.now() - startedAt,
            error: messageOf(error),
          })
        } finally {
          await stop(entry)
        }
      }
      return results
    },

    toolService(input: McpServiceInput): ToolService {
      return createMcpToolService(input, { config, cachedCatalog, catalog, call })
    },

    reconcile(runId: string | undefined, mode: 'begin' | 'end' = 'begin'): void {
      if (runId === undefined) return
      if (mode === 'begin') {
        liveRuns.add(runId)
        // The first turn of a run this process has never seen is the first turn
        // after a restart: the catalog may predate the server's own files.
        if (!knownRuns.has(runId)) {
          knownRuns.add(runId)
          for (const entry of records.values()) {
            if (entry.catalog !== undefined) entry.catalogDirty = true
          }
        }
        return
      }
      liveRuns.delete(runId)
      knownRuns.delete(runId)
      for (const entry of records.values()) {
        entry.runs.delete(runId)
        if (entry.spec.lifecycle !== 'run') continue
        const stillUsed = [...entry.runs].some((id) => liveRuns.has(id))
        if (stillUsed || entry.session === undefined) continue
        const stopping = stop(entry).finally(() => {
          pendingStops.delete(stopping)
        })
        pendingStops.add(stopping)
      }
    },

    async dispose(): Promise<void> {
      disposing ??= (async () => {
        disposed = true
        for (const entry of records.values()) clearIdle(entry)
        const sessions = [...records.values()]
        await Promise.allSettled(sessions.map((entry) => stop(entry)))
        await Promise.allSettled([...pendingStops])
        liveRuns.clear()
        knownRuns.clear()
      })()
      return await disposing
    },
  }
}

/** `Z1_MCP_IDLE_MS`, with `0` meaning "never stop an idle child". */
function idleFromEnv(env: Record<string, string | undefined>): number {
  const raw = env['Z1_MCP_IDLE_MS']?.trim()
  if (raw === undefined || raw === '') return DEFAULT_IDLE_MS
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return DEFAULT_IDLE_MS
  return Math.trunc(value)
}

/**
 * True for a failure that editing the config fixes, so it is not counted.
 *
 * The counter behind `E_GAVE_UP` exists for a server that starts and dies; a
 * missing `${env:NAME}` or a transport this build refuses can never succeed
 * however many times it is retried, and letting it reach five turns "your token
 * is not exported" into "your server failed five times in a row".
 */
function isConfigProblem(error: unknown): boolean {
  if (error instanceof McpConfigError) return true
  return error instanceof McpError && (error.code === 'E_CONFIG' || error.code === 'E_UNSUPPORTED')
}
