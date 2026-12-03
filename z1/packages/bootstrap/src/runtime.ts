/**
 * The composition root: one place that opens the journal, the module store,
 * branch memory and the provider registry, and hands a run its registry and
 * services.
 *
 * A runtime owns **one** `ModuleRuntime` for its whole life: every active
 * module gets a single child process that hosts both its nodes and its granted
 * worker services. Runs share that process; only the services they select and
 * the approvals they register are per run. Host-mode services are imported
 * once into the host process by a `ModuleServiceRuntime`.
 *
 * @module @z1/bootstrap/runtime
 */

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createEnvKeysService } from '@z1/env-keys'
import { createCheckpointStore } from '@z1/checkpoints'
import { SqliteJournal } from '@z1/journal'
import { BranchMemory } from '@z1/memory'
import { ModuleStore, compareVersions, serviceMode } from '@z1/module'
import type { InstalledModule, ModuleServiceKind } from '@z1/module'
import { createInstalledToolService, installedToolsEnabled } from '@z1/installed-tools'
import { createMcpServers, loadMcpConfig } from '@z1/mcp'
import type { McpServers } from '@z1/mcp'
import { createHooksService, hookContext, loadHooksConfig } from '@z1/hooks'
import type { HookContext, HooksService } from '@z1/hooks'
import type { ApprovalDecision, ApprovalRequest, ModelHandle, NodeRegistry } from '@z1/node'
import { createLsp } from '@z1/lsp'
import {
  ModuleRuntime,
  ModuleServiceRuntime,
  StartedServiceRegistry,
  cloneRegistry,
  declarationRegistry,
  installRunProcessExitReaper,
  reapOrphanedTasks,
  workerEnvironment,
} from '@z1/node-host'
import type { ModuleServiceLog, WorkerCapabilityDenial } from '@z1/node-host'
import { createBuiltinRegistry } from '@z1/nodes'
import { ProviderRegistry } from '@z1/provider'
import {
  createSkillSurface,
  discoverSkills,
  emptySkillSurface,
  withSkillTool,
  type SkillSurface,
} from '@z1/skills'
import type { TemplateRegistry } from '@z1/template'
import {
  createMockRuntimeServices,
  createCassetteLlmService,
  createRecordingLlmService,
  type ApprovalService,
  type ArtifactService,
  type FsService,
  type LlmService,
  type RunEvent,
  type RuntimeServices,
  type ToolService,
} from '@z1/runtime'
import { createToolCreatorService, toolCreatorEnabled } from '@z1/tool-creator'
import type { ToolInstallSession } from '@z1/tool-creator'

import { withBackgroundNotices } from './background-notice.ts'
import { loadCassette } from './cassette.ts'
import { checkpointsEnabled, withRunCheckpoints } from './checkpoints.ts'
import type { RuntimeConfig } from './config.ts'
import { createLocalFsService } from './fs-local.ts'
import { createAgentTemplateRegistry, createTemplateRegistry } from './templates.ts'
import { toolCreatorGenerate } from './tool-creator.ts'
import { composeToolService, type ToolServiceMember } from './tool-composite.ts'

/**
 * Directories a generated tool must never write into: the runtime it is running
 * on. A broken runtime cannot be repaired by the agent that broke it, so the
 * list is computed here — where the SDK knows its own location — and handed to
 * the tool sandbox as a capability refusal, not as advice in a prompt.
 *
 * `Z1_PROTECTED_ROOTS` adds host-specific entries, path.delimiter separated.
 */
function resolveProtectedRoots(env: Record<string, string | undefined>): readonly string[] {
  const roots = new Set<string>()
  // .../z1/packages/bootstrap/{src,lib}/runtime.ts -> .../z1/packages
  roots.add(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'))
  roots.add(join(homedir(), '.z1'))
  const extra = env['Z1_PROTECTED_ROOTS']?.trim()
  if (extra !== undefined && extra !== '') {
    for (const entry of extra.split(delimiter)) {
      const value = entry.trim()
      if (value !== '') roots.add(resolve(value))
    }
  }
  return [...roots]
}

export interface RunOverrides {
  /**
   * Identity the run is journaled under. When present, the run's approval is
   * reachable from module code as `approvalFor(runId)` until the handle is
   * disposed.
   */
  runId?: string
  /**
   * What cancels this run: the signal the caller hands `runGraph`, passed here
   * as well rather than a second controller, so the run has one deadline and one
   * interrupt. The runtime routes it to every hook child the run starts, so a
   * Ctrl-C kills a slow hook instead of waiting out its deadline — 10 s by
   * default, 300 s at most — and the call answers `cancelled` (§C.4).
   */
  signal?: AbortSignal
  approval: ApprovalService
  /**
   * Approval policy for module code. Module code is less trusted than a graph,
   * so it defaults to `approval` only when a caller does not distinguish them.
   */
  moduleApproval?: ApprovalService
  llm?: LlmService
  /**
   * The model a host-side tool call uses when it has to make a model call of
   * its own; today only `tool.create` asks. A run without one still works:
   * `tool.create` reports `model_unavailable` rather than guessing a provider.
   */
  model?: ModelHandle
  /** Optional interactive approval and restart path for tool proposals. */
  toolInstall?: ToolInstallSession
  tools?: ToolService
  /**
   * Skills this run exposes and lists. Defaults to discovery in this workspace
   * (user `~/.z1/skills`, repository and workspace `skills/` and `.z1/skills/`) with the
   * `~/.config/z1/skills.json` overlay applied. A caller that already built a
   * surface passes it here — the runtime then uses the *same* object for
   * `skill.load` and for `handle.skills`, which is what a graph must render.
   * `emptySkillSurface()` runs without skills and without the tool.
   */
  skills?: SkillSurface
  fs?: FsService
  artifacts?: ArtifactService
  /**
   * Per-run switch for service modules, host and worker alike. `false` keeps
   * service adapters out of this run while node modules still execute; `true`
   * uses them even when the runtime config turned them off. Defaults to
   * `RuntimeConfig.useServiceModules`.
   */
  useServiceModules?: boolean
  /**
   * Facts a hook payload carries that a run cannot know by itself: the console
   * session id, the prompt role, the autonomy mode and the turn index (§B.2).
   * Filled in by whoever owns the session; a bare run keeps the documented
   * defaults (`coder`, `auto`, `turn: 0`), which a hook can tell apart from a
   * real turn.
   */
  hookContext?: Partial<HookContext>
  onEvent?: (event: RunEvent) => void
  onLog?: RuntimeServices['onLog']
}

export interface RunHandle {
  registry: NodeRegistry
  services: RuntimeServices
  /**
   * The skills this run exposes: `skills` is exactly what the prompt section
   * lists and `tool` is the `skill.load` the services answer (absent at zero
   * skills). One object, so the section and the inventory cannot disagree.
   */
  readonly skills: SkillSurface
  /** Unregisters this run's approvals; never stops the shared module workers. */
  dispose(): Promise<void>
}

export interface Runtime {
  readonly config: RuntimeConfig
  readonly journal: SqliteJournal
  readonly modules: ModuleStore
  readonly memory: BranchMemory | undefined
  readonly providers: ProviderRegistry
  readonly llm: LlmService
  /**
   * Host-process service runtime; `undefined` until a deployment that allows
   * service modules needs it. Worker services live in the shared `ModuleRuntime`.
   */
  readonly serviceModules: ModuleServiceRuntime | undefined
  /**
   * Built-in `agent.loop` plus every static template under `templatesPath`.
   * Reading this is what loads the static files, so a malformed template only
   * affects commands that actually use templates.
   */
  readonly templates: TemplateRegistry
  /** Builtins + declaration stubs for active modules (no workers). */
  readonly registry: NodeRegistry
  /**
   * The one supervisor over every `mcp.json` server, for the life of the
   * process. Nothing is spawned until a run first lists or calls a tool.
   */
  readonly mcp: McpServers
  /**
   * Lifecycle hooks, from the one `hooks.json` read at `createRuntime`.
   *
   * The service is the seam `mcp` already uses: `beginRun` wraps the run's tool
   * service in it, and the session-scoped events (`SessionStart`,
   * `UserPromptSubmit`, `Stop`) are fired by whoever owns a session, a prompt
   * and an answer — the console and the one-shot `z1 "…"`, not `z1 run`.
   */
  readonly hooks: HooksService
  beginRun(overrides: RunOverrides): Promise<RunHandle>
  close(): Promise<void>
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function hasActiveModule(store: ModuleStore): boolean {
  return store.list().some((module) => module.active)
}

/**
 * Built-in nodes only. Commands that inventory or validate a graph without
 * running it use this instead of opening a journal for a throwaway runtime.
 */
export function builtinRegistry(): NodeRegistry {
  return createBuiltinRegistry()
}

/** One teardown step of {@link runTeardown}: what it stops, and what to call it. */
export interface TeardownStep {
  /**
   * The name a failure is reported under. A close that could not stop the MCP
   * servers has to say so in the words of the thing, not as "step 4".
   */
  readonly name: string
  readonly dispose: () => void | Promise<void>
}

/**
 * Run every teardown step, in order, whatever the step before it did.
 *
 * A straight sequence loses everything after the first throw, and a `dispose`
 * that throws is not hypothetical: `BackgroundTasks.dispose()` rewrites
 * `task.json` and fails on a read-only `.z1`. Stopping there would leave the MCP
 * servers, the LSP child and the journal behind, with only the process `exit`
 * hooks to reap them. So each step is awaited on its own, every failure is kept,
 * and the last step runs regardless — which is why the caller's list ends with
 * the journal. The failures are thrown after every step has run, the first one
 * as the `cause`, so a close that was not clean is never reported as one that
 * was.
 */
export async function runTeardown(steps: readonly TeardownStep[]): Promise<void> {
  const failures: { name: string; error: unknown }[] = []
  for (const step of steps) {
    try {
      await step.dispose()
    } catch (error) {
      failures.push({ name: step.name, error })
    }
  }
  const first = failures[0]
  if (first === undefined) return
  const summary = failures.map((failure) => `${failure.name}: ${errorMessage(failure.error)}`)
  throw new Error(
    `close: ${String(failures.length)} teardown step(s) failed (${summary.join('; ')})`,
    { cause: first.error },
  )
}

interface ProvidedService {
  moduleId: string
  version: string
  kind: ModuleServiceKind
  serviceId: string
  instance: unknown
  mode: 'host' | 'worker'
}

/**
 * The chosen adapter of one kind. Only `instance` is read downstream: the
 * record's module id and mode matter for the selection log inside
 * {@link chooseServices}, not for a run. `tools` may be a composite, which no
 * single `ProvidedService` describes.
 */
interface ChosenService {
  instance: unknown
}

/**
 * Decide each kind for one run. Every kind keeps one provider — highest module
 * version wins across host and worker providers; equal versions keep the lower
 * module id. `tools` is the exception: every candidate composes into one
 * service, in candidate order (host modules first, then workers), so a
 * filesystem module and a web module both reach the agent.
 *
 * Every decision is logged to stderr so a `--json` run still shows which
 * provider was chosen, and duplicates are warned about instead of silently
 * shadowed.
 */
function chooseServices(
  candidates: readonly ProvidedService[],
  log: ModuleServiceLog,
): Partial<Record<ModuleServiceKind, ChosenService>> {
  const picked = new Map<ModuleServiceKind, ProvidedService>()
  const toolProviders: ProvidedService[] = []

  for (const service of candidates) {
    if (service.kind === 'tools') {
      toolProviders.push(service)
      continue
    }
    const current = picked.get(service.kind)
    if (current !== undefined) {
      const order = compareVersions(service.version, current.version)
      if (order < 0 || (order === 0 && service.moduleId >= current.moduleId)) {
        log('info', `service ${service.kind} keeps ${current.moduleId}@${current.version}`, {
          ignored: `${service.moduleId}@${service.version}`,
          id: service.serviceId,
        })
        continue
      }
    }
    picked.set(service.kind, service)
    log('info', `service ${service.kind} from ${service.moduleId}@${service.version} (${service.mode})`, {
      id: service.serviceId,
    })
  }

  const chosen: Partial<Record<ModuleServiceKind, ChosenService>> = {}
  for (const [kind, service] of picked) chosen[kind] = { instance: service.instance }

  // A lone tool provider keeps today's behaviour exactly: the same instance,
  // no wrapper, the same single-provider log line.
  const [only] = toolProviders
  if (toolProviders.length === 1 && only !== undefined) {
    chosen.tools = { instance: only.instance }
    log('info', `service tools from ${only.moduleId}@${only.version} (${only.mode})`, {
      id: only.serviceId,
    })
  } else if (toolProviders.length > 1) {
    const members: ToolServiceMember[] = toolProviders.map((provider) => ({
      moduleId: provider.moduleId,
      version: provider.version,
      instance: provider.instance as ToolService,
    }))
    chosen.tools = { instance: composeToolService(members, log) }
    log(
      'info',
      `service tools composed from ${toolProviders
        .map((provider) => `${provider.moduleId}@${provider.version}`)
        .join(', ')}`,
    )
  }

  return chosen
}

/**
 * Open every resource a run may need. The journal and module store must exist
 * now; graphs and templates are created on first use so a read-only command
 * (`z1 tree`) leaves no directories behind.
 */
export async function createRuntime(config: RuntimeConfig): Promise<Runtime> {
  mkdirSync(config.modulesPath, { recursive: true })

  // The MCP config is read first, before anything is opened: a broken file
  // refuses the runtime, and refusing after the journal was created would leave a
  // SQLite file with no owner. Read once, here, so a model that writes an
  // `mcp.json` during a session cannot get a command executed in that session.
  const mcpConfig = loadMcpConfig({ workspace: config.cwd, env: config.env })
  for (const warning of mcpConfig.warnings) {
    // Verbatim: these lines are the MCP config's own, already prefixed `mcp: `,
    // and a person greps for that prefix.
    process.stderr.write(`${warning}\n`)
  }

  // The hooks file is read here, once, for the same reason: a model that writes
  // a `hooks.json` mid-session must not get a command executed in it. Unlike the
  // MCP config it never refuses the runtime — a malformed or untrusted file
  // contributes nothing and says so in one line, because a hook is a convenience
  // a person can lose without losing the session.
  const hooksConfig = loadHooksConfig({ workspace: config.cwd, env: config.env })
  for (const warning of hooksConfig.warnings) process.stderr.write(`${warning}\n`)

  // A background task's record outlives the process that started it. Anything
  // still `running` whose `host.pid` is gone was killed with its owner, so the
  // group is reaped and the record settles as `orphaned` before a worker can
  // start and read a stale row. Idempotent, and it leaves a record alone when
  // its owning z1 is alive — a sibling session's task is not ours to kill.
  await reapOrphanedTasks({ dir: resolve(config.cwd, '.z1', 'bg') })

  const journal = new SqliteJournal(config.dbPath)
  let modules: ModuleStore
  try {
    modules = new ModuleStore(config.modulesPath)
  } catch (error) {
    journal.close()
    throw new Error(`cannot open module store "${config.modulesPath}": ${errorMessage(error)}`)
  }

  const memory = config.useMemory ? new BranchMemory(journal) : undefined
  /**
   * The run's default artifact store: the journal's own `blobs` table.
   *
   * It has to be this one. Before it, `createRuntime` handed every run the
   * mock's in-process `Map`, so an attached image - a digest a message now
   * refers to - vanished with the process and a session reopened tomorrow
   * replayed a part nobody could resolve. Blobs live in the shared journal for
   * the same reason runs and events do: a digest must outlive the process that
   * made it. `put` is synchronous on the same handle the journal writes events
   * with, so the bytes are committed before the `node.completed` naming them.
   */
  const journalArtifacts: ArtifactService = {
    put: async (data, mime) => journal.putBlob(data, mime),
    get: async (hash) => {
      const blob = journal.getBlob(hash)
      if (blob === undefined) throw new Error(`artifact not found: ${hash}`)
      return blob.bytes
    },
  }
  const mock = createMockRuntimeServices()
  // `memory` keeps the mock's in-process map (tests); `local` is the real disk,
  // rooted at the workspace so a relative spill lands under `config.cwd`.
  // A run may still override this with `RunOverrides.fs`.
  const fs: FsService =
    config.fsMode === 'memory' ? mock.fs : createLocalFsService(config.cwd)
  // Worker modules are already fenced by the capability broker, which may grant
  // an absolute path outside the workspace (their own module directory). Give
  // that broker a service that leaves vetted absolute paths alone while still
  // anchoring relative ones; the ambient `fs` above stays fully contained.
  const moduleFs: FsService =
    config.fsMode === 'memory'
      ? mock.fs
      : createLocalFsService(config.cwd, { allowAbsolute: true })
  const providers = new ProviderRegistry({
    providers: config.providers,
    env: config.env,
    mock: mock.llm,
    artifacts: journalArtifacts,
  })
  // A cassette replaces the transport outright: replay must never reach the
  // network, and `--live` is irrelevant to it.
  const llm =
    config.cassette === undefined
      ? config.live
        ? providers.create()
        : mock.llm
      : createCassetteLlmService({ turns: loadCassette(config.cassette) })
  const builtins = builtinRegistry()
  // The builder template is registered eagerly (no file I/O); static files are
  // read on first access, never at construction: one broken `*.json` must not
  // make `z1 run <graph>` fail. A failed load is not cached, so fixing the file
  // fixes the next command in the same process.
  const agentTemplates = createAgentTemplateRegistry()
  let loadedTemplates: TemplateRegistry = agentTemplates
  function templates(): TemplateRegistry {
    if (loadedTemplates !== agentTemplates) return loadedTemplates
    mkdirSync(config.templatesPath, { recursive: true })
    loadedTemplates = createTemplateRegistry(config)
    return loadedTemplates
  }

  /** A store projection, so an approval or rollback is visible immediately. */
  function currentRegistry(): NodeRegistry {
    return config.useModules ? declarationRegistry(builtins, modules) : cloneRegistry(builtins)
  }

  const handles = new Set<RunHandle>()
  let closed = false
  let closing: Promise<void> | undefined

  const serviceLog: ModuleServiceLog = (level, message, data) => {
    // The choice of provider must be visible even in `--json` runs, so it goes
    // to stderr rather than stdout.
    const suffix = data === undefined ? '' : ` ${JSON.stringify(data)}`
    process.stderr.write(`z1: [${level}] ${message}${suffix}\n`)
  }

  // One checkpoint store per Runtime, not per run: the undo history belongs to
  // the workspace, so a resumed or forked run writes into the same index. It
  // holds no handle to dispose — every operation opens, locks and closes — and
  // it never creates the store on its own: a workspace that never mutates a
  // file never gets a `.z1/checkpoints/`.
  const checkpointStore = checkpointsEnabled(config.env)
    ? createCheckpointStore({ workspace: config.cwd, env: config.env, log: serviceLog })
    : undefined

  // One supervisor per process, next to (and independent of) `ModuleRuntime`.
  // Nothing is spawned here: a child starts at the first `list()` or `call()`
  // that needs it.
  const mcp = createMcpServers({ config: mcpConfig, env: config.env, log: serviceLog })

  // One checker per process, beside the MCP supervisor, and nothing is spawned
  // here either: the first `write`/`edit`/`apply_patch` of a `.ts` file starts
  // the child, and `close()` stops it. It is deliberately **runtime**-scoped and
  // not run-scoped — a chat session is many turns, and a 1.45 s cold start on the
  // first edit of every turn is the cost of the other choice (§D.3). What is
  // run-scoped is the baseline map inside `toolService`.
  const lsp = createLsp({ workspace: config.cwd, env: config.env, log: serviceLog })

  // One hook layer per process, beside the MCP supervisor. The log sink is the
  // raw line rather than `serviceLog`: these lines are the hook layer's own, and
  // a `z1:` prefix would make a hook failure look like a service choice.
  const hooks = createHooksService({
    config: hooksConfig,
    workspace: config.cwd,
    env: config.env,
    log: (line) => process.stderr.write(`${line}\n`),
  })

  // --- approval bridge ----------------------------------------------------

  /**
   * Approvals of the runs currently in `beginRun`. Module code is shared across
   * runs (one child per module), so the run id is the only way to reach the
   * connection that started the call.
   */
  const runApprovals = new Map<string, ApprovalService>()
  /**
   * The **decorated** llm service of each live run. The worker bridge resolves
   * a module's model calls through this map, so a module node's turn is
   * journaled under the run whose path caused it instead of the ambient
   * service. Entries are removed on dispose.
   */
  const runLlm = new Map<string, LlmService>()

  /**
   * Resolve a run's approval. Module *nodes* arrive as the pseudo-run
   * `'module'` (the node channel has no run id), which resolves to the most
   * recent live run. A service call that names no run is refused: guessing
   * would let one run answer another's request.
   */
  function approvalForRun(runId: string): ApprovalService | undefined {
    const direct = runApprovals.get(runId)
    if (direct !== undefined) return direct
    if (runId === 'module') {
      let latest: ApprovalService | undefined
      for (const approval of runApprovals.values()) latest = approval
      return latest
    }
    return undefined
  }

  /** The channel module *nodes* use; kept in step with the per-run map. */
  const moduleNodeApproval: ApprovalService = {
    request: async (request: ApprovalRequest, context): Promise<ApprovalDecision> => {
      const approval = approvalForRun('module')
      if (approval === undefined) return 'rejected'
      return await approval.request(request, context)
    },
  }

  // --- persistent module runtime -----------------------------------------

  let moduleRuntime: ModuleRuntime | undefined
  let moduleRuntimeStart: Promise<NodeRegistry> | undefined

  /**
   * The one runtime that owns every module child. Created on first use and
   * reused by every later run; a failed *load* discards it so the next run
   * retries, while a crashed *child* is respawned inside it.
   */
  function moduleRuntimeFor(): ModuleRuntime | undefined {
    if (!config.useModules || !hasActiveModule(modules)) return undefined
    // A module worker spawns `process.run` children, which belong to this host
    // and would otherwise outlive it: `runtime.close()` reaps them through
    // `ModuleWorker.dispose()`, but a one-shot CLI that never closes needs the
    // process `exit` hook. Installing it here (and only here) keeps it to one
    // listener per process; the call itself is idempotent.
    installRunProcessExitReaper()
    moduleRuntime ??= new ModuleRuntime({
      store: modules,
      // Module code sees the same workspace and fs backend as the process.
      workspace: config.cwd,
      // Only the worker allowlist — never all of `process.env` — so a module
      // cannot read provider keys or unrelated secrets. Host-mode services
      // stay in-process and keep the full environment.
      env: workerEnvironment(config.env ?? process.env),
      services: {
        llm,
        llmFor: (runId: string) => runLlm.get(runId),
        tools: mock.tools,
        fs: moduleFs,
        // Assembled here and nowhere else: a worker module's `ctx.artifacts`
        // resolves through the broker to this store, so `image.read` in
        // `z1-tools` writes a digest the provider can read back by hash.
        artifacts: journalArtifacts,
        approval: moduleNodeApproval,
        approvalFor: approvalForRun,
      },
      // A stub would collide with the real definition the worker registers.
      baseRegistry: cloneRegistry(builtins),
      onCapabilityDenied: (info: WorkerCapabilityDenial) => {
        modules.recordDenied(info.moduleId, info.version, `${info.kind}: ${info.detail}`)
      },
      // Nodes and granted worker services share the module's single child.
      loadServices: true,
    })
    return moduleRuntime
  }

  async function startModuleRuntime(runtime: ModuleRuntime): Promise<NodeRegistry> {
    if (moduleRuntimeStart === undefined) {
      const attempt = runtime.start()
      moduleRuntimeStart = attempt
      // Only the current attempt may clear the cache, and a rejected load
      // disposes the object it came from: a later run needs a fresh one.
      void attempt.catch(() => {
        if (moduleRuntimeStart === attempt) {
          moduleRuntimeStart = undefined
          moduleRuntime = undefined
        }
      })
    }
    return await moduleRuntimeStart
  }

  /**
   * Worker-mode service adapters of every active module, taken from the shared
   * `ModuleRuntime`. Built per run — with that run's id attached — so a
   * respawn and a per-run approval are both picked up.
   */
  function workerServices(runId: string | undefined): ProvidedService[] {
    const runtime = moduleRuntime
    if (runtime === undefined) return []
    const provided: ProvidedService[] = []
    for (const installed of modules.list()) {
      if (!installed.active) continue
      const services = runtime.servicesFor(
        installed.manifest.id,
        runId === undefined ? {} : { runId },
      )
      for (const [serviceId, service] of Object.entries(services)) {
        provided.push({
          moduleId: installed.manifest.id,
          version: installed.manifest.version,
          kind: service.kind,
          serviceId,
          instance: service.instance,
          mode: 'worker',
        })
      }
    }
    return provided
  }

  // --- host-mode service modules -----------------------------------------

  let hostRuntime: ModuleServiceRuntime | undefined
  if (config.useModules && config.useServiceModules) hostRuntime = new ModuleServiceRuntime()
  const hostRegistry = new StartedServiceRegistry()

  interface StartedHostModule {
    moduleId: string
    version: string
    started: { services: Record<string, unknown>; dispose(): Promise<void> }
  }
  const startedHostModules: StartedHostModule[] = []
  let providedHostServices: Promise<ProvidedService[]> | undefined

  /**
   * A host runtime exists whenever node modules are allowed: a per-run
   * `useServiceModules: true` must be able to start one even when the config
   * default is off.
   */
  function hostServiceRuntime(): ModuleServiceRuntime | undefined {
    if (!config.useModules) return undefined
    hostRuntime ??= new ModuleServiceRuntime()
    return hostRuntime
  }

  /**
   * Import the **granted** host services of every active module once. The
   * grant is the approval record, so a service the grant omits is never
   * imported; a pre-R3 grant (`services: []`) starts nothing.
   */
  async function ensureHostServices(): Promise<ProvidedService[]> {
    const runtime = hostServiceRuntime()
    if (runtime === undefined) return []
    if (providedHostServices === undefined) {
      const attempt = startHostServices(runtime)
      providedHostServices = attempt
      void attempt.catch(() => {
        if (providedHostServices === attempt) providedHostServices = undefined
      })
    }
    return await providedHostServices
  }

  async function startHostServices(runtime: ModuleServiceRuntime): Promise<ProvidedService[]> {
    const provided: ProvidedService[] = []

    const rollback = async (): Promise<void> => {
      await Promise.allSettled(
        startedHostModules.splice(0).map((entry) => entry.started.dispose()),
      )
      hostRegistry.clear()
    }

    try {
      for (const installed of modules.list()) {
        // A close() while starting must not leave a started service behind
        // with no owner to dispose it.
        if (closed) throw new Error('runtime is closed')
        if (!installed.active) continue

        const granted = installed.grant.services ?? []
        const declarations = granted.filter(
          (declaration) => serviceMode(declaration) === 'host',
        )
        if (declarations.length === 0) continue

        const { id: moduleId, version } = installed.manifest
        // Only the host declarations, and only the grant's capabilities: a
        // mixed module must not import its worker services into the host, and
        // the manifest is a request while the grant is the authority.
        const projected: InstalledModule = {
          ...installed,
          manifest: {
            ...installed.manifest,
            services: [...declarations],
            capabilities: installed.grant.capabilities,
          },
        }
        let started: StartedHostModule['started']
        try {
          started = await runtime.start(projected, {
            log: serviceLog,
            registry: hostRegistry,
            workspace: config.cwd,
          })
        } catch (error) {
          throw new Error(
            `cannot start host service module "${moduleId}"@${version}: ${errorMessage(error)}`,
          )
        }
        startedHostModules.push({ moduleId, version, started })
        for (const declaration of declarations) {
          provided.push({
            moduleId,
            version,
            kind: declaration.kind,
            serviceId: declaration.id,
            instance: started.services[declaration.id],
            mode: 'host',
          })
        }
      }
      return provided
    } catch (error) {
      await rollback()
      throw error instanceof Error && error.message === 'runtime is closed'
        ? error
        : new Error(`cannot start service modules: ${errorMessage(error)}`)
    }
  }

  /**
   * One instance per kind for this run. Host services are started once (they
   * are in-process and ambient); worker adapters are rebuilt per run. The
   * choice itself is never cached, so run 1 can ignore services while run 2
   * uses them.
   */
  async function selectServices(
    runId: string | undefined,
  ): Promise<Partial<Record<ModuleServiceKind, ChosenService>>> {
    const candidates: ProvidedService[] = []
    candidates.push(...(await ensureHostServices()))
    if (closed) throw new Error('runtime is closed')
    candidates.push(...workerServices(runId))
    return chooseServices(candidates, serviceLog)
  }

  const runtime: Runtime = {
    config,
    journal,
    modules,
    memory,
    providers,
    llm,
    get serviceModules(): ModuleServiceRuntime | undefined {
      return hostRuntime
    },
    get templates(): TemplateRegistry {
      return templates()
    },
    get registry(): NodeRegistry {
      return currentRegistry()
    },
    mcp,
    hooks,

    async beginRun(overrides: RunOverrides): Promise<RunHandle> {
      if (closed) throw new Error('runtime is closed')

      // Recorded before anything starts, so a `lifecycle: "run"` server knows
      // which runs are live. It re-reads nothing: the config was read once.
      mcp.reconcile(overrides.runId)

      let registry: NodeRegistry = cloneRegistry(builtins)
      let services: RuntimeServices | undefined
      /**
       * The recording service this run's module bridge resolves through
       * `runLlm`. It is *not* `services.llm`: the background notice rides in
       * front of the turn's request, and a module's own model call is not the
       * turn — handing the note to one would claim it without the agent reading
       * it.
       */
      let moduleLlm: LlmService | undefined
      let skillSurface: SkillSurface = overrides.skills ?? emptySkillSurface()
      const approval = overrides.moduleApproval ?? overrides.approval

      // A run is visible to `close()` from the moment it starts, even though
      // its services and module workers only exist after the first `await`.
      // `dispose()` waits for that startup to settle so a close mid-startup
      // still unregisters the run.
      let settleStartup = (): void => {}
      const startup = new Promise<void>((resolve) => {
        settleStartup = resolve
      })
      let disposed: Promise<void> | undefined
      const handle: RunHandle = {
        get registry(): NodeRegistry {
          return registry
        },
        get services(): RuntimeServices {
          if (services === undefined) throw new Error('run services are not ready')
          return services
        },
        get skills(): SkillSurface {
          return skillSurface
        },
        dispose: (): Promise<void> => {
          disposed ??= (async () => {
            await startup
            if (overrides.runId !== undefined) {
              // Only remove our own mapping: a resumed run may have re-bound it.
              if (runApprovals.get(overrides.runId) === approval) {
                runApprovals.delete(overrides.runId)
              }
              if (moduleLlm !== undefined && runLlm.get(overrides.runId) === moduleLlm) {
                runLlm.delete(overrides.runId)
              }
            }
            handles.delete(handle)
            // The supervisor decides what that ends: a `lifecycle: "run"`
            // server with no live run left is stopped, a session one is not.
            mcp.reconcile(overrides.runId, 'end')
          })()
          return disposed
        },
      }
      handles.add(handle)
      if (overrides.runId !== undefined) runApprovals.set(overrides.runId, approval)

      try {
        const shared = moduleRuntimeFor()
        if (shared !== undefined) {
          // Execution uses the real registry; `runtime.registry` keeps the
          // declaration stubs for validation and `node.list`.
          registry = await startModuleRuntime(shared)
        }
        if (closed) throw new Error('runtime is closed')

        // `--no-modules` disables host *and* worker services: it removes the
        // module layer, not just node execution.
        const useServiceModules =
          config.useModules && (overrides.useServiceModules ?? config.useServiceModules)
        const provided = useServiceModules ? await selectServices(overrides.runId) : {}
        const runTools =
          overrides.tools ?? (provided.tools?.instance as ToolService | undefined) ?? mock.tools
        // Diagnostics sit at the **bottom** of the chain, directly over the
        // module's service: they see the bytes the module produced, before any
        // decorator can rewrite them, and an installed tool, an MCP server or
        // `tool.create` wraps *outside*, so none of them can bypass the check
        // (§B.1). A hook that reformats a file runs inside this layer, which is
        // why the block describes what is actually on disk.
        const withDiagnostics = lsp.toolService({ inner: runTools })
        // Installed z2q tools answer their own names before anything the run
        // brought, and every other name goes to `runTools` untouched. On by
        // default, like `tool.create`: a tool a person installed by hand is the
        // point of the feature. `Z1_INSTALLED_TOOLS=0` hands the run the very
        // same instance it had.
        const loadInstalledTools = installedToolsEnabled(config.env)
        const withInstalledTools = loadInstalledTools
          ? createInstalledToolService({
              inner: withDiagnostics,
              workspace: config.cwd,
              protectedRoots: resolveProtectedRoots(config.env),
              log: serviceLog,
            })
          : withDiagnostics
        // `env.keys` is composed unconditionally: every run has a workspace, and
        // the point of the tool is that a model cannot be without it — a switch
        // would be a way to forget to set a variable and lose the only thing
        // that tells a person their `.env` is committed. It sits outside the
        // installed tools, so an installed tool can never shadow it, and inside
        // `tool.create`, which keeps its own inventory honest.
        const withEnvKeys = createEnvKeysService({
          inner: withInstalledTools,
          workspace: config.cwd,
          log: serviceLog,
        })
        // Recording wraps whichever transport won, so a provider, a module
        // adapter or a cassette replay is journaled identically. Named once
        // because `tool.create` makes its model call through the same service.
        const runLlmService = createRecordingLlmService({
          inner: overrides.llm ?? (provided.llm?.instance as LlmService | undefined) ?? llm,
          journal,
          mode: config.recordLlm,
          ...(overrides.runId === undefined ? {} : { runId: overrides.runId }),
          ...(overrides.onEvent === undefined ? {} : { onEvent: overrides.onEvent }),
        })
        const toolGenerate =
          overrides.model === undefined
            ? undefined
            : toolCreatorGenerate(runLlmService, overrides.model)
        // The turn's notice (§C.6): whatever finished since the last turn rides
        // in front of the first request this run makes, and is claimed as it is
        // delivered. Composed **outside** the recording decorator, so the
        // journal holds the text the model actually read. `tool.create` and the
        // module bridge keep `runLlmService`: those calls are not the turn.
        const turnLlmService = withBackgroundNotices({
          inner: runLlmService,
          workspace: config.cwd,
        })
        // Resolved once because two services need it: the run's `artifacts` and
        // the MCP decorator, which puts a server's image or audio block here so
        // it is addressable by hash instead of inlined into a transcript.
        const runArtifacts: ArtifactService =
          overrides.artifacts ??
          (provided.artifacts?.instance as ArtifactService | undefined) ??
          journalArtifacts
        // MCP sits above `env.keys` and the installed/module tools, so no module
        // can answer an `mcp.` name (§C.6). Approval is asked here, before any
        // byte reaches a server, and never cached.
        const withMcp = mcp.toolService({
          inner: withEnvKeys,
          approval: overrides.approval,
          artifacts: runArtifacts,
          ...(overrides.runId === undefined ? {} : { runId: overrides.runId }),
          log: serviceLog,
        })
        // `skill.load` is a **system** tool, so it is composed the way `env.keys`
        // is: outside every module, installed tool and MCP server, so none of
        // them can answer its name, and inside `tool.create`, which lists it in
        // its own inventory. It is composed only when a skill is discoverable:
        // at zero skills the prompt has no `## Skills` section, and a run that
        // advertises an unused tool would be the same mismatch in reverse.
        //
        // The surface is the single source of truth: `skillSurface.skills` is
        // what `handle.skills` hands the graph, and `skillSurface.tool` is what
        // the services answer, from one list of enabled names.
        skillSurface =
          overrides.skills ??
          createSkillSurface(discoverSkills({ cwd: config.cwd, env: config.env }), {
            // `allowed-tools` is checked against what this run actually
            // exposes. Listing is what the turn's chat request already does
            // before the model can call any tool, so this costs no extra spawn.
            listToolNames: async () => (await withMcp.list()).map((schema) => schema.name),
          })
        const withSkills =
          skillSurface.tool === undefined
            ? withMcp
            : await withSkillTool(withMcp, skillSurface.tool, {
                // A module or a server that claims `skill.load` must not win:
                // the prompt is about to name the tool, so the system tool
                // answers it and the shadowed row is reported, not dropped in
                // silence.
                onDuplicate: (name) =>
                  serviceLog(
                    'warn',
                    `skills: the run already had a tool "${name}"; the host skill tool answers that name`,
                  ),
              })

        // On by default; `Z1_TOOL_CREATOR=0` turns the creator off, and then the
        // run's tool service is the very same instance it was. Without a run
        // model the tool keeps reporting `model_unavailable` instead of calling
        // a model it cannot name: the creator is a host hook, never a guessed
        // provider. It sits outside the installed tools, so the creator sees them
        // in its own inventory and `tool.create` is still the name the model asks
        // for.
        const runToolsService = toolCreatorEnabled(config.env)
          ? createToolCreatorService({
              inner: withSkills,
              workspace: config.cwd,
              log: serviceLog,
              ...(toolGenerate === undefined ? {} : { generate: toolGenerate }),
              ...(!loadInstalledTools || overrides.toolInstall === undefined ? {} : { installSession: overrides.toolInstall }),
            })
          : withSkills
        // Checkpoints sit directly inside the hooks: they must see every name
        // the model can call — including the ones `tool.create`, MCP, `env.keys`,
        // the installed tools and the module composite answer — because a capture
        // taken inside a decorator would miss the paths that decorator itself
        // mutates. When the store is off or absent the run's service is the very
        // instance it had.
        const withCheckpoints =
          checkpointStore === undefined
            ? runToolsService
            : withRunCheckpoints(runToolsService, {
                store: checkpointStore,
                log: serviceLog,
                facts: {
                  runId: overrides.runId ?? '',
                  ...(overrides.hookContext?.sessionId === undefined
                    ? {}
                    : { sessionId: overrides.hookContext.sessionId }),
                  ...(overrides.hookContext?.turn === undefined
                    ? {}
                    : { turn: overrides.hookContext.turn }),
                },
              })
        // Hooks are **outermost**, above checkpoints as well as `tool.create`,
        // the installed tools, `env.keys` and `@z1/mcp`: a `PreToolUse` deny then
        // costs no approval prompt, sends no byte to a server and leaves no
        // checkpoint — a deny that still copied a blob and bumped a revision for
        // a write that never happened would be worth nothing. Only one decorator
        // can hold the outermost position and it is this one (§D.1). It is still
        // *inside* the tool gate, which wraps whatever this run returns, so a
        // hook can never observe or resurrect a name the run does not advertise.
        const withHooks = hooks.toolService({
          inner: withCheckpoints,
          context: hookContext({
            runId: overrides.runId ?? '',
            cwd: config.cwd,
            ...overrides.hookContext,
          }),
          // The run's own cancel, so Ctrl-C reaches a hook child (§C.4).
          ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
        })

        services = {
          llm: turnLlmService,
          // Hooks never add, remove or rewrite a schema: with no hooks
          // configured this is the very instance the run had before.
          tools: withHooks,
          fs: overrides.fs ?? (provided.fs?.instance as FsService | undefined) ?? fs,
          artifacts: runArtifacts,
          approval: overrides.approval,
          ...(provided.memory === undefined
            ? memory === undefined
              ? {}
              : { memory }
            : { memory: provided.memory.instance as NonNullable<RuntimeServices['memory']> }),
          ...(overrides.onEvent === undefined ? {} : { onEvent: overrides.onEvent }),
          ...(overrides.onLog === undefined ? {} : { onLog: overrides.onLog }),
        }

        moduleLlm = runLlmService
        if (overrides.runId !== undefined) runLlm.set(overrides.runId, runLlmService)
        if (closed) throw new Error('runtime is closed')
        return handle
      } catch (error) {
        settleStartup()
        await handle.dispose()
        throw error
      } finally {
        settleStartup()
      }
    },

    async close(): Promise<void> {
      closing ??= (async () => {
        closed = true
        // Every step runs even when an earlier one throws, and the journal is
        // closed last whatever happened: a failing `dispose` in the middle used
        // to leave the MCP servers and the LSP child alive and the journal open,
        // with the memoised rejection as the only record of it.
        await runTeardown([
          {
            name: 'runs',
            dispose: async () => {
              await Promise.allSettled([...handles].map((handle) => handle.dispose()))
            },
          },
          {
            // The persistent runtime is disposed exactly once, after every run
            // has unregistered: node executions and worker services share it.
            name: 'module runtime',
            dispose: async () => {
              await moduleRuntime?.dispose()
              moduleRuntime = undefined
              moduleRuntimeStart = undefined
            },
          },
          {
            name: 'host services',
            dispose: async () => {
              await Promise.allSettled(
                startedHostModules.splice(0).map((entry) => entry.started.dispose()),
              )
              hostRegistry.clear()
              providedHostServices = undefined
            },
          },
          {
            // Every hook child still in flight: abort signals the group, the
            // grace SIGKILLs it, and the asynchronous hooks settle or are gone.
            // Before the MCP sweep, so a hook cannot observe a half-closed
            // supervisor.
            name: 'hooks',
            dispose: () => hooks.dispose(),
          },
          {
            // Every MCP child: SIGTERM, grace, SIGKILL; every pending request
            // rejected with `E_SHUTDOWN`; every timer cleared. Idempotent.
            name: 'mcp',
            dispose: () => mcp.dispose(),
          },
          {
            // The checker child: `{op:'dispose'}`, 200 ms, SIGTERM, 1 s, SIGKILL,
            // and untracked from the host registry either way (§D.3). This is
            // the only thing that stops it — a run's `dispose()` must not, or a
            // chat session would pay a cold start on the first edit of every
            // turn.
            name: 'lsp',
            dispose: () => lsp.dispose(),
          },
          { name: 'journal', dispose: () => journal.close() },
        ])
      })()
      return await closing
    },
  }

  return runtime
}
