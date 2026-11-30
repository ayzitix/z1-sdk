export const PACKAGE = '@z1/node-host'

export type {
  ServiceCallOptions,
  StartedWorker,
  WorkerCapabilityDenial,
  WorkerExecutionHooks,
  WorkerHostOptions,
  WorkerHostServices,
  WorkerLogEvent,
  WorkerStreamEvent,
} from './host.ts'
export { ModuleWorker, bootstrapPackageRoot, resolveWorkerBootstrap } from './host.ts'
export { DEFAULT_SERVICE_CALL_TIMEOUT_MS } from './host.ts'
export {
  DEFAULT_PROCESS_TIMEOUT_MS,
  MAX_PROCESS_TIMEOUT_MS,
  PROCESS_KILL_GRACE_MS,
  WINDOWS_CHILD_ENV,
  executionProcessOwner,
  installRunProcessExitReaper,
  killAllRunProcesses,
  killRunProcessesFor,
  liveRunProcessPids,
  liveRunProcessPidsFor,
  runProcess,
  serviceCallProcessOwner,
  signalProcessGroup,
  trackHostChild,
  untrackHostChild,
} from './process-run.ts'
export { baseProcessEnv, clampProcessOption, isInheritedProcessEnvKey } from './process-run.ts'
export type { RunProcessOptions, RunProcessOwner } from './process-run.ts'
export { workerEnvironment } from './worker-env.ts'
export {
  BACKGROUND_DIR_LEAF,
  BACKGROUND_DIR_NAME,
  BACKGROUND_GITIGNORE,
  BACKGROUND_LOG_FILE,
  BACKGROUND_RECORD_FILE,
  BACKGROUND_SCHEMA_VERSION,
  BACKGROUND_SIGNALS,
  BACKGROUND_STATES,
  BackgroundTaskError,
  BackgroundTasks,
  KEEP_DAYS,
  KEEP_FINISHED_TASKS,
  KEEP_LOG_BYTES,
  KILL_GRACE_MS,
  MAX_LOG_BYTES,
  MAX_OUTPUT_CHUNK,
  MAX_OUTPUT_LIMIT,
  MAX_TASKS,
  SHORT_EXIT_GRACE_MS,
  STOP_WAIT_MS,
  backgroundExitReaperInstalled,
  backgroundLogBytes,
  backgroundTaskDir,
  backgroundTasksDir,
  groupIsAlive,
  installBackgroundExitReaper,
  isTerminalBackgroundState,
  killBackgroundGroups,
  listBackgroundTasks,
  liveBackgroundGroupPids,
  parseBackgroundTaskRecord,
  processIsAlive,
  readBackgroundTaskRecord,
  signalBackgroundGroup,
  unregisterBackgroundGroup,
  writeBackgroundTaskRecord,
} from './background.ts'
export type {
  BackgroundGroupTarget,
  BackgroundTaskListing,
  BackgroundTaskRecord,
  BackgroundTasksOptions,
} from './background.ts'
export { orphanCandidates, reapOrphanedTasks } from './background-reap.ts'
export type { ReapOrphanedTasksOptions } from './background-reap.ts'
export {
  BACKGROUND_NOTICE_TAIL,
  BACKGROUND_NOTICE_TOKEN,
  MAX_NOTICES_PER_TURN,
  drainBackgroundNotices,
  formatBackgroundElapsed,
  formatBackgroundNotice,
  markBackgroundNotified,
  shouldAnnounceBackgroundTask,
} from './background-notice.ts'
export type { BackgroundNotice, BackgroundNoticeDrain } from './background-notice.ts'
export {
  cloneRegistry,
  declarationRegistry,
  stubNodeDefinition,
} from './declarations.ts'
export type { ModuleRuntimeOptions, ModuleWorkerService } from './runtime.ts'
export { ModuleRuntime } from './runtime.ts'
export type {
  ModuleServiceContext,
  ModuleServiceEntrypoints,
  ModuleServiceEnvironment,
  ModuleServiceFactory,
  ModuleServiceLog,
  ModuleServiceLogLevel,
  StartedModuleServices,
} from './services.ts'
export { ModuleServiceRuntime, StartedServiceRegistry } from './services.ts'
export type {
  ArtifactPutFileRequest,
  ArtifactPutFileResult,
  BackgroundTaskReadRequest,
  BackgroundTaskSnapshot,
  BackgroundTaskStartRequest,
  BackgroundTaskStatus,
  FsListEntry,
  FsListResult,
  FsStatResult,
  ProcessRunRequest,
  ProcessRunResult,
  WorkerNodeInfo,
  WorkerServiceInfo,
} from './protocol.ts'
export {
  MAX_IMAGE_BYTES,
  MAX_PIXELS_PER_STORED_BYTE,
  describeImageRejection,
  imageHeader,
  readImageBytes,
  readImageFile,
  refusedFormat,
  stripMetadata,
} from './image.ts'
export type { ImageHeader, RefusedFormat, StoredImage } from './image.ts'
export {
  workerArtifactService,
  workerFsService,
  workerLlmService,
  workerMemoryService,
  workerToolService,
} from './adapters.ts'
export {
  asJsonOutputs,
  declaredPortToPortSpec,
  moduleCapabilities,
  moduleNodeDefinition,
} from './adapter.ts'
export type { ModuleWorkerSource } from './adapter.ts'
