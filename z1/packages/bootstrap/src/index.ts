export const PACKAGE = '@z1/bootstrap'

export {
  DEFAULT_CONFIG,
  DEFAULT_DB_PATH,
  DEFAULT_GRAPHS_PATH,
  DEFAULT_MODULES_PATH,
  DEFAULT_TEMPLATES_PATH,
  loadRuntimeConfig,
} from './config.ts'
export type { LoadRuntimeConfigOptions, FsMode, RuntimeConfig } from './config.ts'
export { checkpointsEnabled, checkpointScope, withRunCheckpoints } from './checkpoints.ts'
export type { CheckpointRunFacts } from './checkpoints.ts'
export { createLocalFsService } from './fs-local.ts'
export { createTemplateRegistry } from './templates.ts'
// The notice seam: a caller that owns a prompt (the console, a script) drains
// what finished and gets the text to put in the next turn's seed, with the
// claim-once order already inside. `createRuntime` uses the same seam.
export { takeBackgroundNotices } from './background-notice.ts'
export type { BackgroundNote } from './background-notice.ts'
export {
  PACKAGE as SESSION_PACKAGE,
  SESSION_SCHEMA_VERSION,
  SessionClearedError,
  SessionTooNewError,
  createSessionStore,
  findRepoRoot,
  resolveSessionRoot,
} from '@z1/session'
export type {
  AppendTurnOptions,
  CreateSessionStoreOptions,
  ListSessionsOptions,
  NewSessionInput,
  ResolvedSessionRoot,
  ResolveSessionRootOptions,
  Session,
  SessionMeta,
  SessionMetaPatch,
  SessionModel,
  SessionParent,
  SessionRootMode,
  SessionStore,
  SessionSummary,
} from '@z1/session'
export { CassetteExportError, exportCassette, loadCassette } from './cassette.ts'
export { builtinRegistry, createRuntime } from './runtime.ts'
export type { RunHandle, RunOverrides, Runtime } from './runtime.ts'
export { createToolInstallSession } from '@z1/tool-creator'
export type { ToolInstallSession } from '@z1/tool-creator'
// A run's skills: the caller renders `handle.skills.skills` as the prompt
// section and cannot build a section for a run that has no `skill.load`.
export { createSkillSurface, discoverSkills, emptySkillSurface, renderSkillResult } from '@z1/skills'
export type { SkillCatalog, SkillRecord, SkillSurface, SkillWarning } from '@z1/skills'
// `z1-cli` reads `runtime.mcp` for the startup line and the five verbs, so the
// supervisor's own types belong here rather than behind a second import.
export { createMcpServers, loadMcpConfig } from '@z1/mcp'
export type {
  McpConfig,
  McpConfigFile,
  McpProbeResult,
  McpServerSpec,
  McpServerStatus,
  McpServers,
} from '@z1/mcp'
// `z1-cli` fires the three session-scoped events through `runtime.hooks` and
// prints its one-line config notes, so the layer's own types belong here rather
// than behind a second import.
export { createHooksService, hookContext, loadHooksConfig } from '@z1/hooks'
export type {
  HookContext,
  HookEvent,
  HookEventResult,
  HookRunEntry,
  HookSpec,
  HooksConfig,
  HooksConfigFile,
  HooksService,
  SessionHookInputs,
} from '@z1/hooks'
