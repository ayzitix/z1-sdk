/**
 * A mistake in a file must not spend the five-strike budget.
 *
 * The counter behind `E_GAVE_UP` exists for a server that starts and dies. A
 * config the user can fix — an unset `${env:NAME}`, a transport this build
 * cannot run — can never succeed however often it is retried, and letting it
 * reach five turns "your token is not exported" into "your server failed five
 * times in a row", which is a lie about where the problem is.
 */

import { join } from 'node:path'

import { expect, test } from 'vitest'

import { createMockRuntimeServices } from '@z1/runtime'

import {
  MCP_DEFAULT_TIMEOUTS,
  createMcpServers,
  type McpConfig,
  type McpServerSpec,
} from '../src/index.ts'
import { configFor, removeDirectory, temporaryDirectory, textOf } from './fixtures.ts'

const NO_TOOLS = {
  async list() {
    return []
  },
  async call() {
    throw new Error('the inner service has no tools')
  },
}

const ALLOW_ALL = {
  async request() {
    return 'allowed-once' as const
  },
}

test('a missing ${env:NAME} answers the config line on every call and never E_GAVE_UP', async () => {
  const workspace = await temporaryDirectory('unusable-env')
  const config = configFor(workspace, {
    docs: {
      type: 'http',
      url: 'http://127.0.0.1:1/mcp',
      headers: { Authorization: 'Bearer ${env:Z1_MCP_TEST_MISSING_TOKEN}' },
    },
  })
  const supervisor = createMcpServers({
    config,
    idleMs: 0,
    env: { ...process.env, Z1_MCP_TEST_MISSING_TOKEN: undefined },
  })
  const mock = createMockRuntimeServices()
  try {
    const tools = supervisor.toolService({
      inner: NO_TOOLS,
      approval: ALLOW_ALL,
      artifacts: mock.artifacts,
    })
    const messages: string[] = []
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const message = await tools.call('mcp.docs.echo', {}).then(
        () => '<it was not refused>',
        (error: unknown) => textOf(error),
      )
      messages.push(message)
    }

    for (const message of messages) {
      expect(message).toContain('needs Z1_MCP_TEST_MISSING_TOKEN, which is not set (headers.Authorization)')
      expect(message).not.toContain('five')
      expect(message).not.toContain('E_GAVE_UP')
    }
    // The point of the fix: six attempts, and the budget is untouched.
    expect(supervisor.statuses()[0]?.failures).toBe(0)
    expect(messages.at(-1)).toBe(messages[0])
  } finally {
    await supervisor.dispose()
    await removeDirectory(workspace)
  }
})

test('a hand-built http spec with no url is E_UNSUPPORTED, and no budget is spent', async () => {
  const workspace = await temporaryDirectory('unusable-url')
  const spec: McpServerSpec = {
    name: 'docs',
    type: 'http',
    args: [],
    cwd: workspace,
    env: {},
    envAllow: [],
    headers: {},
    disabled: false,
    timeouts: MCP_DEFAULT_TIMEOUTS,
    approval: 'annotations',
    lifecycle: 'session',
    source: { kind: 'file', path: join(workspace, 'mcp.json'), read: true },
  }
  const config: McpConfig = {
    servers: new Map([['docs', spec]]),
    files: [],
    warnings: [],
    workspace,
  }
  const supervisor = createMcpServers({ config, idleMs: 0 })
  const mock = createMockRuntimeServices()
  try {
    const tools = supervisor.toolService({
      inner: NO_TOOLS,
      approval: ALLOW_ALL,
      artifacts: mock.artifacts,
    })
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const message = await tools.call('mcp.docs.echo', {}).then(
        () => '<it was not refused>',
        (error: unknown) => textOf(error),
      )
      expect(message).toBe('mcp: server "docs" is an http server with no "url"')
    }
    expect(supervisor.statuses()[0]?.failures).toBe(0)
    expect(supervisor.statuses()[0]?.lastError).toBe('mcp: server "docs" is an http server with no "url"')
  } finally {
    await supervisor.dispose()
    await removeDirectory(workspace)
  }
})
