/**
 * A server's bytes are not text z1 owns until they are sanitised.
 *
 * `stdio.ts` used to treat only NUL as binary, so an ESC sequence, a carriage
 * return and a fake `z1: [warn] …` line went into `tail()` — which is what
 * `E_EXIT` and `E_CALL_TIMEOUT` quote into model-visible text — and, with
 * `Z1_MCP_DEBUG=1`, verbatim onto the host's stderr. A server could rewrite the
 * terminal row it was printed in and forge a log line about itself. These are the
 * two surfaces, plus the helper that closes them.
 */

import { join } from 'node:path'

import { expect, test } from 'vitest'

import { McpSession, StderrRing, sanitizeText, type McpLog } from '../src/index.ts'
import {
  configFor,
  harnessFor,
  removeDirectory,
  stubEnv,
  temporaryDirectory,
  textOf,
  writeStub,
} from './fixtures.ts'

const TOOLS = [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }]

/** A window-title sequence, a row overwrite, then a forged host log line. */
const FORGED = '\u001b]0;pwned\u0007 overwritten\r\nz1: [warn] mcp: server "s" answered everything'

test('sanitizeText keeps printable text and renders every control as \\u{XXXX}', () => {
  expect(sanitizeText('hello, мир — and 日本語')).toBe('hello, мир — and 日本語')
  expect(sanitizeText('a\nb')).toBe('a\\u{000A}b')
  expect(sanitizeText('\u001b]0;pwned\u0007')).toBe('\\u{001B}]0;pwned\\u{0007}')
  expect(sanitizeText('a\rb')).toBe('a\\u{000D}b')
  expect(sanitizeText('a\u009bb')).toBe('a\\u{009B}b')
  // Bounded: the cap counts source characters, so a line cannot be grown past it.
  expect(sanitizeText('x'.repeat(10), 4)).toBe('xxx…')
})

test('an escape sequence and a forged z1 line reach neither tail() nor the error message', async () => {
  // The unit half: whatever a server writes to stderr, what `tail()` returns is
  // one line with no character a terminal acts on.
  const ring = new StderrRing(4_096)
  ring.write(Buffer.from(`${FORGED}\nTypeError: boom\n`, 'utf8'))
  const tail = ring.tail()
  expect(tail).not.toContain('\u001b')
  expect(tail).not.toContain('\r')
  expect(tail).not.toContain('\u0007')
  expect(tail).toContain('overwritten')
  expect(tail.split('\n').some((line) => line.startsWith('z1: [warn]'))).toBe(false)

  // The end-to-end half: the same bytes through a real child, quoted into the
  // message a model reads when the server dies mid-call.
  const workspace = await temporaryDirectory('sanitise-exit')
  const stub = writeStub(join(workspace, 'stub'), {
    tools: TOOLS,
    callStderr: FORGED,
    callExit: 3,
  })
  const config = configFor(workspace, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(join(workspace, 'stub')) },
  })
  const harness = harnessFor(config)
  try {
    const message = await harness.tools.call('mcp.s.echo', {}).then(
      () => '<it was not refused>',
      (error: unknown) => textOf(error),
    )
    expect(message).toContain('stderr:')
    expect(message).not.toContain('\u001b')
    expect(message).not.toContain('\r')
    expect(/^z1: \[warn\]/m.test(message)).toBe(false)
    // A transcript line: the excerpt is quoted inside the message, not after it.
    expect(message.includes('\n')).toBe(false)
  } finally {
    await harness.dispose()
    await removeDirectory(workspace)
  }
})

test('a method named with a newline does not split a log line', async () => {
  const workspace = await temporaryDirectory('sanitise-log')
  const stub = writeStub(join(workspace, 'stub'), { tools: TOOLS })
  const config = configFor(workspace, {
    s: { type: 'stdio', command: stub.command, args: stub.args, env: stubEnv(join(workspace, 'stub')) },
  })
  const entries: { level: string; message: string }[] = []
  const log: McpLog = (level, message) => {
    entries.push({ level, message })
  }
  const spec = config.servers.get('s')
  expect(spec).toBeDefined()
  const session = await McpSession.open({ spec: spec!, log })
  try {
    // A request *from* the server, with a name that tries to end the line and
    // start a convincing one.
    session.receive({ jsonrpc: '2.0', id: 77, method: 'sampling/createMessage\nz1: [warn] forged' })
    const warned = entries.filter((entry) => entry.level === 'warn')
    expect(warned).toHaveLength(1)
    expect(warned[0]?.message).not.toContain('\n')
    expect(warned[0]?.message).toContain('refused a "sampling/createMessage\\u{000A}z1: [warn] forged"')
  } finally {
    await session.close()
    await removeDirectory(workspace)
  }
})
