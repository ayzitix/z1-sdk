/**
 * The one error shape an MCP failure has.
 *
 * MCP failures are **thrown** from the tool service, because a throw is the
 * channel the runtime already has: `z1.tool.call` catches it and the model
 * receives `{ "error": "<message>" }` as a tool result. The run continues, the
 * graph does not unwind, and no journal row is marked failed — a server that
 * dies is something the model can retry or work around, not a broken graph.
 *
 * The message is therefore written for the model, not for a log: it names the
 * server, the tool and what to do next, in one line. `code` is what a host
 * branches on, and it is never prefixed into the message (unlike
 * `@z1/env-keys`), because the message is the model's whole explanation and
 * `E_UNKNOWN_TOOL: unknown tool "…"` would spend the first words on a token the
 * model cannot use.
 *
 * @module @z1/mcp/errors
 */

/** Every code an {@link McpError} carries. */
export const MCP_ERROR_CODES = [
  /** The server answered a protocol version this client cannot speak. */
  'E_VERSION',
  /** `initialize` was not answered within `timeouts.startMs`; the child is gone. */
  'E_INIT_TIMEOUT',
  /** One `tools/call` was not answered within its own deadline; the child is gone. */
  'E_CALL_TIMEOUT',
  /** One `tools/list` page was not answered in time; the child is kept. */
  'E_LIST_TIMEOUT',
  /** The child exited while a request was pending. */
  'E_EXIT',
  /** A call arrived inside the restart window, so it failed instead of waiting. */
  'E_RESTARTING',
  /** Five consecutive failures: only a new process or `z1 mcp test` restarts it. */
  'E_GAVE_UP',
  /** The approval broker refused the call; nothing reached the server. */
  'E_REJECTED',
  /** The name is not in the server's catalog (with the closest match, when one is near). */
  'E_UNKNOWN_TOOL',
  /** The server is `disabled: true` in its config file. */
  'E_DISABLED',
  /** The tool was dropped from the catalog: a name collision, or a schema over budget. */
  'E_NOT_REGISTERED',
  /** One stdout line exceeded {@link MAX_FRAME_BYTES}. */
  'E_FRAME_TOO_LARGE',
  /** HTTP 401/403: no OAuth, no refresh — the token belongs in `headers`. */
  'E_HTTP_AUTH',
  /** A non-2xx answer this transport cannot read as a reply (a 500, a redirect, a 405). */
  'E_HTTP_STATUS',
  /** The request never reached the server: no route, no DNS, a refused connection. */
  'E_HTTP_REQUEST',
  /** An HTTP response the transport does not understand. */
  'E_HTTP_CONTENT_TYPE',
  /** `404` with a session id, and the re-`initialize` failed too. */
  'E_SESSION_EXPIRED',
  /** The server sent something JSON-RPC does not allow. */
  'E_PROTOCOL',
  /** `tools/call` answered `isError: true`: the server's own failure text. */
  'E_TOOL',
  /** A JSON-RPC `error` object in reply to our request. */
  'E_RPC',
  /** The runtime is closing; nothing new may be sent. */
  'E_SHUTDOWN',
  /** The child could not be spawned at all (ENOENT, cwd missing, `${env:…}` unset). */
  'E_SPAWN',
  /** A config file could not be read; the runtime refuses to start without it. */
  'E_CONFIG',
  /**
   * A spec asked for something this build cannot run.
   *
   * No loading path produces this any more: `type` is validated to `stdio` or
   * `http` and both transports exist. It survives for a hand-built spec, and it
   * is a *config* failure, so it never spends the give-up budget (§D.3).
   */
  'E_UNSUPPORTED',
] as const

export type McpErrorCode = (typeof MCP_ERROR_CODES)[number]

/**
 * A refused or failed MCP operation.
 *
 * `server` and `tool` are recorded as fields so a host can react without
 * re-parsing the message; `code` is the stable half and the message is the
 * human half. Both are built once, here.
 */
export class McpError extends Error {
  readonly code: McpErrorCode
  readonly server: string | undefined
  readonly tool: string | undefined

  constructor(
    code: McpErrorCode,
    message: string,
    details: { server?: string; tool?: string; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'McpError'
    this.code = code
    this.server = details.server
    this.tool = details.tool
  }
}

/**
 * A config file that could not be read, parsed or validated.
 *
 * Separate from {@link McpError} because its message is printed as one line by
 * a command, never returned to a model, and because a caller that catches it
 * wants to exit non-zero without a run.
 */
export class McpConfigError extends Error {
  /** The file the line is about; absolute, as it was read. */
  readonly file: string | undefined

  constructor(message: string, options: { file?: string; cause?: unknown } = {}) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    )
    this.name = 'McpConfigError'
    this.file = options.file
  }
}

/** `error.message`, for a `catch` that only needs the text. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** True for a throw this package made, so a caller can re-throw it untouched. */
export function isMcpError(error: unknown): error is McpError {
  return error instanceof McpError
}
