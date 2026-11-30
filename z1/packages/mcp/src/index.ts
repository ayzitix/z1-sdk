/**
 * `@z1/mcp`: a stdio MCP client with no MCP SDK dependency.
 *
 * The transport is newline-delimited JSON-RPC written by hand, so the whole
 * connection is readable in this package: `framing.ts` splits stdout, `stdio.ts`
 * owns the child, `session.ts` owns ids and deadlines, `catalog.ts` composes
 * names, `result.ts` maps content, `service.ts` is the tool decorator and
 * `servers.ts` is the one supervisor a `Runtime` holds.
 *
 * Nothing here spawns on import or on construction: a server starts at the first
 * `list()` or `call()` that needs it, and the host's `beginRun`/`close()` decide
 * how long it lives. That is what keeps five configured servers from being five
 * resident processes for a session that used one of them once.
 *
 * @module @z1/mcp
 */

export const PACKAGE = '@z1/mcp'

export { MCP_ERROR_CODES, McpConfigError, McpError, isMcpError, messageOf } from './errors.ts'
export type { McpErrorCode } from './errors.ts'

export {
  MCP_CONFIG_SCHEMA_VERSION,
  MCP_DEFAULT_TIMEOUTS,
  MCP_ENV_REFERENCE,
  MCP_HOST_OWNED_HEADERS,
  MCP_MAX_CALL_TIMEOUT_MS,
  MCP_MAX_ENV_ALLOW,
  MCP_MAX_LIST_MS,
  MCP_MAX_START_MS,
  MCP_SERVER_NAME_PATTERN,
  hasEnvReference,
  interpolateEnv,
  loadMcpConfig,
  mcpUserConfigPath,
  mcpWorkspaceConfigPath,
  readMcpDocument,
  resolvePath,
} from './config.ts'
export type {
  LoadMcpConfigOptions,
  McpApproval,
  McpConfig,
  McpConfigFile,
  McpDocument,
  McpLifecycle,
  McpServerSpec,
  McpTimeouts,
  ReadMcpDocumentOptions,
} from './config.ts'

export { MAX_FRAME_BYTES, LineFramer, encodeFrame, parseFrame } from './framing.ts'
export type { FrameSink } from './framing.ts'

export {
  MCP_WINDOWS_ENV,
  STDERR_RETAIN_CHARS,
  STDIO_KILL_GRACE_MS,
  StderrRing,
  StdioTransport,
  buildServerEnv,
  createStdioTransport,
} from './stdio.ts'
export type { StdioTransportHandlers, StdioTransportOptions, TransportExit } from './stdio.ts'

export {
  CANCEL_GRACE_MS,
  MCP_CLIENT_NAME,
  MCP_CLIENT_VERSION,
  MCP_PROTOCOL_VERSION,
  OLDEST_SUPPORTED_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  McpSession,
} from './session.ts'
export type { McpHandshake, McpListPage, McpSessionOptions, SessionTransport } from './session.ts'

export {
  HTTP_DELETE_TIMEOUT_MS,
  HTTP_DIAGNOSTIC_CHARS,
  MCP_PROTOCOL_VERSION_HEADER,
  MCP_SESSION_ID_HEADER,
  HttpTransport,
  SseFramer,
  createHttpTransport,
} from './http.ts'
export type { HttpSendOptions, HttpTransportOptions } from './http.ts'

export { sanitizeText } from './text.ts'

export {
  MAX_DESCRIPTION_CHARS,
  MAX_PUBLIC_TOOL_LENGTH,
  MAX_SERVER_SCHEMA_BYTES,
  MAX_TITLE_CHARS,
  MAX_TOOL_SCHEMA_BYTES,
  PUBLIC_TOOL_NAME_PATTERN,
  buildCatalog,
  closestToolName,
  foldDescription,
  levenshtein,
  normalizeAnnotations,
  normalizeInputSchema,
  publicToolName,
  safeToolSegment,
} from './catalog.ts'
export type {
  CatalogInput,
  McpAnnotations,
  McpCatalog,
  McpToolEntry,
  SkippedTool,
} from './catalog.ts'

export {
  MAX_ARTIFACT_BYTES,
  MAX_INLINE_RESOURCE_CHARS,
  MAX_RESULT_ATTACHMENTS,
  MAX_RESULT_TEXT_CHARS,
  clipText,
  mapToolResult,
} from './result.ts'
export type { McpResultContext } from './result.ts'

export {
  MAX_PREVIEW_ARGS_CHARS,
  MCP_TOOL_PREFIX,
  createMcpToolService,
  needsApproval,
  parsePublicName,
} from './service.ts'
export type { McpCallRequest, McpServiceInput, McpToolSource } from './service.ts'

export {
  BASE_BACKOFF_MS,
  DEFAULT_IDLE_MS,
  MAX_BACKOFF_MS,
  MAX_CATALOG_PAGES,
  MAX_CATALOG_TOOLS,
  MAX_FAILURES,
  createMcpServers,
} from './servers.ts'
export type {
  McpProbeResult,
  McpServerState,
  McpServerStatus,
  McpServers,
  McpServersOptions,
  McpSupervisor,
} from './servers.ts'

export { debugStderrSink, silentMcpLog, stderrMcpLog } from './log.ts'
export type { McpLog, McpLogLevel } from './log.ts'
