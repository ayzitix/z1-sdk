/**
 * The one logger shape `@z1/mcp` takes.
 *
 * `bootstrap/src/runtime.ts` already has `serviceLog` in exactly this form
 * (`z1: [level] message data` on stderr), and §D.5 asks for the same line for a
 * server's own output: `Z1_MCP_DEBUG=1` mirrors every stderr line a child wrote
 * as `z1: [debug] mcp.fs: <line>`, which is where a person debugging a server
 * looks first.
 *
 * A package that is handed no logger stays silent: tests and `z1 mcp status`
 * are quiet unless they ask for a line, and nothing here ever writes to stdout.
 *
 * @module @z1/mcp/log
 */

import type { Json } from '@z1/node'

import { sanitizeText } from './text.ts'

export type McpLogLevel = 'debug' | 'info' | 'warn' | 'error'

export type McpLog = (level: McpLogLevel, message: string, data?: Json) => void

/** Absent logger: every call is a no-op. */
export const silentMcpLog: McpLog = () => {}

/** The host's format, kept here so a caller with no `serviceLog` still matches it. */
export const stderrMcpLog: McpLog = (level, message, data) => {
  const suffix = data === undefined ? '' : ` ${JSON.stringify(data)}`
  process.stderr.write(`z1: [${level}] ${message}${suffix}\n`)
}

/**
 * `Z1_MCP_DEBUG=1`: mirror a child's stderr into the host log.
 *
 * Returns a line sink or `undefined`, so the transport does nothing at all when
 * the switch is off — a debug mirror is not a formatter that runs and discards.
 *
 * Each line is sanitised on the way out. This is the boundary where a server's
 * bytes become a line z1 wrote: mirrored verbatim, a `\x1b]0;` in the middle of
 * one becomes a window-title change on the user's terminal, and a mirrored line
 * reading `z1: [warn] …` is indistinguishable from a warning this host emitted.
 */
export function debugStderrSink(
  server: string,
  log: McpLog | undefined,
  env: Record<string, string | undefined> = process.env,
): ((line: string) => void) | undefined {
  const raw = env['Z1_MCP_DEBUG']?.trim().toLowerCase()
  if (raw !== '1' && raw !== 'true') return undefined
  const target = log ?? stderrMcpLog
  return (line: string) => {
    if (line.trim() === '') return
    target('debug', `mcp.${server}: ${sanitizeText(line)}`)
  }
}
