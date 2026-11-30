/**
 * The Streamable HTTP transport, against a real server on loopback.
 *
 * Every case starts its own `node:http` server bound to `127.0.0.1` port 0 —
 * never the public network, and never a mocked `fetch`: the thing under test is
 * the wire (a POST per message, a header the server minted, a body that arrives
 * in three chunks), and a mock would let a wrong header pass.
 *
 * The cases are the ones §B.6 names: a JSON reply, an event-stream reply split
 * across chunks, a status the transport cannot read as a reply, the session id,
 * the `DELETE` on close, and a request whose deadline expires.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import { createMockRuntimeServices } from '@z1/runtime'
import { afterEach, expect, test } from 'vitest'

import { createMcpServers, type McpConfig, type McpSupervisor } from '../src/index.ts'
import {
  configFor,
  harnessFor,
  removeDirectory,
  temporaryDirectory,
  textOf,
  waitFor,
  type Harness,
} from './fixtures.ts'

interface Recorded {
  readonly method: string
  readonly headers: IncomingMessage['headers']
  readonly body: string
}

interface Loopback {
  readonly url: string
  readonly requests: Recorded[]
  /** Requests the client aborted: the response closed without ever finishing. */
  readonly aborted: Recorded[]
  close(): Promise<void>
}

type Handler = (request: Recorded, response: ServerResponse) => void | Promise<void>

/** One `node:http` server on 127.0.0.1, recording everything it received. */
async function loopback(handler: Handler): Promise<Loopback> {
  const requests: Recorded[] = []
  const aborted: Recorded[] = []
  const server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
    incoming.on('end', () => {
      const record: Recorded = {
        method: incoming.method ?? '',
        headers: incoming.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(record)
      response.on('close', () => {
        if (!response.writableEnded) aborted.push(record)
      })
      void Promise.resolve(handler(record, response)).catch(() => {
        response.destroy()
      })
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    aborted,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    },
  }
}

const TOOLS = [
  { name: 'echo', description: 'echo a string', inputSchema: { type: 'object', properties: {} } },
]

const INITIALIZE_RESULT = {
  protocolVersion: '2025-11-25',
  capabilities: { tools: {} },
  serverInfo: { name: 'http-stub', version: '1.0.0' },
}

function bodyOf(record: Recorded): Record<string, unknown> {
  try {
    const parsed = JSON.parse(record.body) as unknown
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function methodOf(record: Recorded): unknown {
  return bodyOf(record)['method']
}

/**
 * The bits every case shares: answer one JSON-RPC request with `result`, and
 * mint `sess-1` on `initialize` the way a real Streamable HTTP server does.
 */
function answer(
  record: Recorded,
  response: ServerResponse,
  result: unknown,
  sessionId = 'sess-1',
): void {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (methodOf(record) === 'initialize') headers['mcp-session-id'] = sessionId
  else if (typeof record.headers['mcp-session-id'] === 'string') {
    headers['mcp-session-id'] = record.headers['mcp-session-id']
  }
  response.writeHead(200, headers)
  response.end(JSON.stringify({ jsonrpc: '2.0', id: bodyOf(record)['id'], result }))
}

const workspaces: string[] = []
const harnesses: Harness[] = []
const servers: Loopback[] = []

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose()
  for (const server of servers.splice(0)) await server.close()
  for (const workspace of workspaces.splice(0)) await removeDirectory(workspace)
})

async function setup(
  handler: Handler,
  options: { timeouts?: Record<string, number>; headers?: Record<string, string> } = {},
): Promise<{ server: Loopback; harness: Harness }> {
  const server = await loopback(handler)
  servers.push(server)
  const workspace = await temporaryDirectory('http')
  workspaces.push(workspace)
  const config = configFor(workspace, {
    docs: {
      type: 'http',
      url: server.url,
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...(options.timeouts === undefined ? {} : { timeouts: options.timeouts }),
    },
  })
  const harness = harnessFor(config)
  harnesses.push(harness)
  return { server, harness }
}

/** A refusal, as the message the model would read. */
async function refusalOf(promise: Promise<unknown>): Promise<string> {
  return await promise.then(
    () => {
      throw new Error('the call should have been refused')
    },
    (error: unknown) => textOf(error),
  )
}

/** A harness over a supervisor a test built itself, so `afterEach` disposes it. */
function harnessOver(config: McpConfig, supervisor: McpSupervisor): Harness {
  const mock = createMockRuntimeServices()
  return {
    config,
    supervisor,
    artifacts: mock.artifacts,
    tools: supervisor.toolService({
      inner: {
        async list() {
          return []
        },
        async call() {
          throw new Error('the inner service has no tools')
        },
      },
      approval: {
        async request() {
          return 'allowed-once' as const
        },
      },
      artifacts: mock.artifacts,
    }),
    approvals: [],
    dispose: async () => {
      await supervisor.dispose()
    },
  }
}

test('a plain JSON reply answers initialize, tools/list and tools/call over one POST each', async () => {
  const { server, harness } = await setup((record, response) => {
    const method = methodOf(record)
    if (method === 'initialize') return answer(record, response, INITIALIZE_RESULT)
    if (method === 'notifications/initialized') return void response.writeHead(202).end()
    if (method === 'tools/list') return answer(record, response, { tools: TOOLS })
    if (method === 'tools/call') {
      return answer(record, response, { content: [{ type: 'text', text: 'ok echo' }] })
    }
    response.writeHead(404).end()
  })

  expect((await harness.tools.list()).map((schema) => schema.name)).toContain('mcp.docs.echo')
  expect(await harness.tools.call('mcp.docs.echo', { text: 'hi' })).toBe('ok echo')

  const initialize = server.requests[0]
  expect(initialize?.headers['content-type']).toBe('application/json')
  expect(String(initialize?.headers['accept'])).toContain('text/event-stream')
  // The handshake must not announce a version or a session it does not have yet.
  expect(initialize?.headers['mcp-session-id']).toBeUndefined()
  expect(initialize?.headers['mcp-protocol-version']).toBeUndefined()

  const list = server.requests.find((record) => methodOf(record) === 'tools/list')
  expect(list?.headers['mcp-session-id']).toBe('sess-1')
  expect(list?.headers['mcp-protocol-version']).toBe('2025-11-25')
})

test('an event-stream reply split across chunks is assembled and answers the call', async () => {
  const { server, harness } = await setup((record, response) => {
    const method = methodOf(record)
    if (method === 'initialize') return answer(record, response, INITIALIZE_RESULT)
    if (method === 'notifications/initialized') return void response.writeHead(202).end()
    if (method === 'tools/list') return answer(record, response, { tools: TOOLS })
    // A keep-alive comment, then one frame cut in the middle of its JSON, then
    // the rest with CRLF line endings. A reader that assumed one chunk per frame
    // loses the answer here.
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const frame = JSON.stringify({
      jsonrpc: '2.0',
      id: bodyOf(record)['id'],
      result: { content: [{ type: 'text', text: 'from the stream' }] },
    })
    response.write(': keep-alive\n\n')
    setTimeout(() => {
      response.write(`data: ${frame.slice(0, 20)}`)
    }, 10)
    setTimeout(() => {
      response.write(`${frame.slice(20)}\r\n\r\n`)
      response.end()
    }, 20)
  })

  await harness.tools.list()
  expect(await harness.tools.call('mcp.docs.echo', {})).toBe('from the stream')
  const call = server.requests.find((record) => methodOf(record) === 'tools/call')
  expect(call?.headers['mcp-session-id']).toBe('sess-1')
})

test('a 500 is E_HTTP_STATUS, naming the status and quoting what the server said', async () => {
  const { harness } = await setup((record, response) => {
    const method = methodOf(record)
    if (method === 'initialize') return answer(record, response, INITIALIZE_RESULT)
    if (method === 'notifications/initialized') return void response.writeHead(202).end()
    if (method === 'tools/list') return answer(record, response, { tools: TOOLS })
    response.writeHead(500, { 'content-type': 'text/plain' }).end('the database is on fire')
  })

  await harness.tools.list()
  const failure = await refusalOf(harness.tools.call('mcp.docs.echo', {}))
  expect(failure).toContain('answered HTTP 500 to tools/call')
  expect(failure).toContain('the database is on fire')
  // A server's own words reach the message sanitised and on one line, never as a
  // second line of their own.
  expect(failure).not.toContain('\n')
  expect(harness.supervisor.statuses()[0]?.lastError).toContain('HTTP 500')
})

test('the session id the server minted is stored and sent on every later request', async () => {
  const { server, harness } = await setup((record, response) => {
    const method = methodOf(record)
    if (method === 'initialize') return answer(record, response, INITIALIZE_RESULT, 'sess-42')
    // Without the id this is a session the server does not know.
    if (record.headers['mcp-session-id'] !== 'sess-42') {
      response.writeHead(404, { 'content-type': 'text/plain' }).end('no such session')
      return
    }
    if (method === 'notifications/initialized') return void response.writeHead(202).end()
    if (method === 'tools/list') return answer(record, response, { tools: TOOLS })
    answer(record, response, { content: [{ type: 'text', text: 'ok echo' }] })
  })

  expect((await harness.tools.list()).map((schema) => schema.name)).toContain('mcp.docs.echo')
  expect(await harness.tools.call('mcp.docs.echo', {})).toBe('ok echo')

  const later = server.requests.filter((record) => methodOf(record) !== 'initialize')
  expect(later.length).toBeGreaterThan(1)
  for (const record of later) expect(record.headers['mcp-session-id']).toBe('sess-42')
})

test('dispose() sends the DELETE that ends the session', async () => {
  const { server, harness } = await setup((record, response) => {
    if (record.method === 'DELETE') return void response.writeHead(204).end()
    const method = methodOf(record)
    if (method === 'initialize') return answer(record, response, INITIALIZE_RESULT)
    if (method === 'notifications/initialized') return void response.writeHead(202).end()
    answer(record, response, { tools: TOOLS })
  })

  await harness.tools.list()
  expect(server.requests.some((record) => record.method === 'DELETE')).toBe(false)
  await harness.dispose()

  const remove = server.requests.find((record) => record.method === 'DELETE')
  expect(remove).toBeDefined()
  expect(remove?.headers['mcp-session-id']).toBe('sess-1')
})

test('a request that is never answered times out and is aborted, not killed', async () => {
  const { server, harness } = await setup(
    (record, response) => {
      if (methodOf(record) === 'initialize') {
        // Headers, then nothing: the deadline is the only thing that ends this.
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' })
        return
      }
      response.writeHead(202).end()
    },
    { timeouts: { startMs: 150 } },
  )

  const failure = await refusalOf(harness.tools.call('mcp.docs.echo', {}))
  expect(failure).toContain('did not answer initialize within 150 ms')
  expect(failure).toContain('aborted the request')
  // There is no child to kill, so a message about signals would describe
  // something that did not happen.
  expect(failure).not.toContain('SIGTERM')
  await waitFor(() => server.aborted.length > 0, 'the server to see the request aborted', 3_000)
  expect(harness.supervisor.statuses()[0]?.failures).toBe(1)
})

test('a 401 is E_HTTP_AUTH, and the message sends the user to headers', async () => {
  const { harness } = await setup((_record, response) => {
    response.writeHead(401, { 'content-type': 'text/plain' }).end('unauthorised')
  })

  const failure = await refusalOf(harness.tools.call('mcp.docs.echo', {}))
  expect(failure).toContain('answered HTTP 401 to initialize')
  expect(failure).toContain('put the token in "headers"')
  expect(failure).toContain('${env:NAME}')
})

test('a 202 with no body is E_PROTOCOL, because a request needs a result', async () => {
  const { harness } = await setup((record, response) => {
    const method = methodOf(record)
    if (method === 'initialize') return answer(record, response, INITIALIZE_RESULT)
    if (method === 'notifications/initialized') return void response.writeHead(202).end()
    if (method === 'tools/list') return answer(record, response, { tools: TOOLS })
    response.writeHead(202).end()
  })

  await harness.tools.list()
  const failure = await refusalOf(harness.tools.call('mcp.docs.echo', {}))
  expect(failure).toContain('answered tools/call with HTTP 202 and no body')
  expect(failure).toContain('a request needs a result')
})

test('the version header carries what the server answered, not what was asked', async () => {
  const { server, harness } = await setup((record, response) => {
    const method = methodOf(record)
    if (method === 'initialize') {
      // A server that clamps to an older date than the client offered.
      return answer(record, response, { ...INITIALIZE_RESULT, protocolVersion: '2024-11-05' })
    }
    if (method === 'notifications/initialized') return void response.writeHead(202).end()
    answer(record, response, { tools: TOOLS })
  })

  await harness.tools.list()
  expect(harness.supervisor.statuses()[0]?.protocolVersion).toBe('2024-11-05')
  const list = server.requests.find((record) => methodOf(record) === 'tools/list')
  expect(list?.headers['mcp-protocol-version']).toBe('2024-11-05')
})

test('a 404 on a live session is E_SESSION_EXPIRED, and the next call handshakes again', async () => {
  let expired = false
  let minted = 0
  const { server, harness } = await setup((record, response) => {
    const method = methodOf(record)
    if (method === 'initialize') {
      minted += 1
      return answer(record, response, INITIALIZE_RESULT, `sess-${String(minted)}`)
    }
    if (method === 'notifications/initialized') return void response.writeHead(202).end()
    // The server restarted its own state: the id it minted is not one it knows.
    if (expired) {
      response.writeHead(404, { 'content-type': 'text/plain' }).end('no such session')
      return
    }
    if (method === 'tools/list') return answer(record, response, { tools: TOOLS })
    answer(record, response, { content: [{ type: 'text', text: 'ok echo' }] })
  })

  await harness.tools.list()
  expired = true
  const failure = await refusalOf(harness.tools.call('mcp.docs.echo', {}))
  expect(failure).toContain('no longer knows session sess-1')
  expect(failure).toContain('the next call starts a new handshake')
  // An expired session is not a dying server: nothing is counted.
  expect(harness.supervisor.statuses()[0]?.failures).toBe(0)

  expired = false
  expect(await harness.tools.call('mcp.docs.echo', {})).toBe('ok echo')
  const handshakes = server.requests.filter((record) => methodOf(record) === 'initialize')
  expect(handshakes).toHaveLength(2)
  const last = server.requests.at(-1)
  expect(last?.headers['mcp-session-id']).toBe('sess-2')
})

test('an idle http session is stopped, and stopping it sends the DELETE', async () => {
  const { server } = await setup((record, response) => {
    if (record.method === 'DELETE') return void response.writeHead(204).end()
    const method = methodOf(record)
    if (method === 'initialize') return answer(record, response, INITIALIZE_RESULT)
    if (method === 'notifications/initialized') return void response.writeHead(202).end()
    answer(record, response, { tools: TOOLS })
  })
  const workspace = await temporaryDirectory('http-idle')
  workspaces.push(workspace)
  const config = configFor(workspace, { docs: { type: 'http', url: server.url } })
  // The idle stop a stdio child gets, with the end an HTTP session has: a
  // session left alone is closed, and closing it means the DELETE.
  const supervisor = createMcpServers({ config, idleMs: 50 })
  const harness = harnessOver(config, supervisor)
  harnesses.push(harness)

  expect((await harness.tools.list()).map((schema) => schema.name)).toContain('mcp.docs.echo')
  await waitFor(
    () => server.requests.some((record) => record.method === 'DELETE'),
    'the idle session to be stopped',
    3_000,
  )
  expect(supervisor.statuses()[0]?.state).toBe('stopped')
})
