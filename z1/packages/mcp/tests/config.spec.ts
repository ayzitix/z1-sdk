/**
 * `mcp.json`: which files are read, in what order, and what each refusal says.
 *
 * The trust gate is the one test here that is about security rather than
 * convenience: a workspace file may start commands, so it is read only when the
 * directory is trusted, and an untrusted one is skipped with exactly one line —
 * not refused, because every person who clones a repository would then be unable
 * to run it.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { McpConfigError, buildServerEnv, loadMcpConfig, mcpUserConfigPath } from '../src/index.ts'
import { removeDirectory, temporaryDirectory } from './fixtures.ts'

let root: string

beforeAll(async () => {
  root = await temporaryDirectory('config')
})

afterAll(async () => {
  await removeDirectory(root)
})

/** A workspace with an optional `<ws>/mcp.json` and an optional user file. */
async function workspace(
  label: string,
  body: { workspace?: unknown; user?: unknown },
): Promise<{ directory: string; xdg: string; env: Record<string, string> }> {
  const directory = join(root, label)
  mkdirSync(directory, { recursive: true })
  const xdg = join(directory, 'xdg')
  mkdirSync(join(xdg, 'z1'), { recursive: true })
  if (body.workspace !== undefined) {
    writeFileSync(join(directory, 'mcp.json'), JSON.stringify(body.workspace), 'utf8')
  }
  if (body.user !== undefined) {
    writeFileSync(join(xdg, 'z1', 'mcp.json'), JSON.stringify(body.user), 'utf8')
  }
  return { directory, xdg, env: { XDG_CONFIG_HOME: xdg } }
}

const stdio = (command = 'node'): unknown => ({
  schemaVersion: 1,
  servers: { fs: { type: 'stdio', command } },
})

/** The message a config error carries, for a one-line assertion. */
function messageFrom(load: () => unknown): string {
  try {
    load()
  } catch (error) {
    expect(error).toBeInstanceOf(McpConfigError)
    return (error as Error).message
  }
  throw new Error('expected the config to be refused')
}

describe('path precedence', () => {
  test('an explicit file replaces both sources, and never merges', async () => {
    const { directory, env } = await workspace('precedence', {
      workspace: { schemaVersion: 1, servers: { ws: { type: 'stdio', command: 'node' } } },
      user: { schemaVersion: 1, servers: { user: { type: 'stdio', command: 'node' } } },
    })
    const pinned = join(directory, 'pinned.json')
    writeFileSync(
      pinned,
      JSON.stringify({ schemaVersion: 1, servers: { pinned: { type: 'stdio', command: 'node' } } }),
      'utf8',
    )
    const config = loadMcpConfig({
      workspace: directory,
      env: { ...env, Z1_MCP_FILE: pinned, Z1_TRUST_CONFIG: '1' },
      file: pinned,
    })
    expect([...config.servers.keys()]).toEqual(['pinned'])
    expect(config.files).toHaveLength(1)
    expect(config.files[0]?.kind).toBe('file')
  })

  test('Z1_MCP_FILE beats the two files, and a relative path resolves against the workspace', async () => {
    const { directory, env } = await workspace('env-file', {
      workspace: { schemaVersion: 1, servers: { ws: { type: 'stdio', command: 'node' } } },
      user: { schemaVersion: 1, servers: { user: { type: 'stdio', command: 'node' } } },
    })
    writeFileSync(
      join(directory, 'other.json'),
      JSON.stringify({ schemaVersion: 1, servers: { other: { type: 'stdio', command: 'node' } } }),
      'utf8',
    )
    const config = loadMcpConfig({
      workspace: directory,
      env: { ...env, Z1_MCP_FILE: 'other.json', Z1_TRUST_CONFIG: '1' },
    })
    expect([...config.servers.keys()]).toEqual(['other'])
    expect(config.files[0]?.path).toBe(join(directory, 'other.json'))
  })

  test('home and workspace merge by name, and the workspace entry wins', async () => {
    const { directory, env } = await workspace('merge', {
      user: {
        schemaVersion: 1,
        servers: {
          fs: { type: 'stdio', command: 'from-home' },
          only: { type: 'stdio', command: 'only-home' },
        },
      },
      workspace: { schemaVersion: 1, servers: { fs: { type: 'stdio', command: 'from-workspace' } } },
    })
    const config = loadMcpConfig({
      workspace: directory,
      env: { ...env, Z1_TRUST_CONFIG: '1' },
    })
    expect([...config.servers.keys()]).toEqual(['fs', 'only'])
    expect(config.servers.get('fs')?.command).toBe('from-workspace')
    expect(config.servers.get('fs')?.source.kind).toBe('workspace')
    expect(config.servers.get('only')?.source.kind).toBe('user')
    expect(config.warnings).toEqual([])
  })

  test('an untrusted workspace file is skipped with exactly one line', async () => {
    const { directory, env } = await workspace('untrusted', {
      workspace: { schemaVersion: 1, servers: { ws: { type: 'stdio', command: 'node' } } },
      user: { schemaVersion: 1, servers: { user: { type: 'stdio', command: 'node' } } },
    })
    const config = loadMcpConfig({ workspace: directory, env })
    expect([...config.servers.keys()]).toEqual(['user'])
    expect(config.warnings).toEqual([
      'mcp: ./mcp.json ignored: a workspace file may start commands; set Z1_TRUST_CONFIG=1 to trust this directory',
    ])
    const workspaceFile = config.files.find((file) => file.kind === 'workspace')
    expect(workspaceFile?.read).toBe(false)
    expect(workspaceFile?.note).toContain('set Z1_TRUST_CONFIG=1 to trust this directory')
  })

  test('a missing user file is not an error', async () => {
    const { directory, env } = await workspace('empty', {})
    const config = loadMcpConfig({ workspace: directory, env })
    expect(config.servers.size).toBe(0)
    expect(config.files[0]?.read).toBe(false)
    expect(mcpUserConfigPath(env)).toBe(join(env['XDG_CONFIG_HOME'] ?? '', 'z1', 'mcp.json'))
  })
})

describe('validation', () => {
  /** Load one raw body as if it were the whole config, and return the refusal. */
  function refuse(body: unknown, env: Record<string, string> = {}): string {
    const directory = join(root, `refuse-${Math.random().toString(16).slice(2)}`)
    mkdirSync(directory, { recursive: true })
    const file = join(directory, 'mcp.json')
    writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    const message = messageFrom(() => loadMcpConfig({ workspace: directory, file, env }))
    // Every caller prints the message as one line, and a grep looks for `mcp: `.
    expect(message.startsWith('mcp: "')).toBe(true)
    expect(message.includes('\n')).toBe(false)
    return message
  }

  const cases: readonly (readonly [string, unknown, RegExp])[] = [
    [
      'an unknown top-level key',
      { schemaVersion: 1, servers: {}, servers2: {} },
      /has unknown key "servers2"; expected schemaVersion, defaults, servers$/,
    ],
    [
      'an invalid server name',
      { schemaVersion: 1, servers: { 'fs.read': { type: 'stdio', command: 'node' } } },
      /: server "fs\.read" has an invalid name; a server name is a lower-case letter, then letters, digits, "-" or "_", at most 32 characters$/,
    ],
    [
      'an unknown server key',
      { schemaVersion: 1, servers: { fs: { type: 'stdio', command: 'node', commnad: 'x' } } },
      /: server "fs" has unknown key "commnad"; expected type, command, args, cwd, env, envAllow, url, headers, disabled, timeouts, approval, lifecycle$/,
    ],
    [
      'an http server that also has a command',
      { schemaVersion: 1, servers: { docs: { type: 'http', url: 'https://x.test/mcp', command: 'node' } } },
      /: server "docs" is http and has "command"; a server is stdio or http, not both$/,
    ],
    [
      'a relative url',
      { schemaVersion: 1, servers: { docs: { type: 'http', url: '/mcp' } } },
      /: server "docs"\.url must be an absolute http or https URL$/,
    ],
    [
      'a non-string header',
      {
        schemaVersion: 1,
        servers: { docs: { type: 'http', url: 'https://x.test/mcp', headers: { Authorization: 1 } } },
      },
      /: server "docs"\.headers\.Authorization must be a string$/,
    ],
    [
      'a host-owned header',
      {
        schemaVersion: 1,
        servers: { docs: { type: 'http', url: 'https://x.test/mcp', headers: { Accept: 'text/plain' } } },
      },
      /: server "docs"\.headers\.Accept is set by z1; remove it$/,
    ],
    [
      'a call timeout over the cap',
      { schemaVersion: 1, servers: { fs: { type: 'stdio', command: 'node', timeouts: { callMs: 300000 } } } },
      /: server "fs"\.timeouts\.callMs must be an integer between 1 and 240000$/,
    ],
    [
      'the deprecated sse transport, refused by name',
      { schemaVersion: 1, servers: { x: { type: 'sse', url: 'https://x.test/sse' } } },
      /: server "x" type "sse" is not supported; use "http" \(Streamable HTTP\)$/,
    ],
    [
      'a missing command on a stdio server',
      { schemaVersion: 1, servers: { fs: { type: 'stdio' } } },
      /: server "fs"\.command is required for a stdio server$/,
    ],
    [
      'an envAllow entry that is not a name',
      { schemaVersion: 1, servers: { fs: { type: 'stdio', command: 'node', envAllow: ['1BAD'] } } },
      /: server "fs"\.envAllow must list variable names, got "1BAD"$/,
    ],
    [
      'an unknown defaults key',
      { schemaVersion: 1, defaults: { timeouts: {}, approval: 'never', extra: true }, servers: {} },
      /: defaults has unknown key "extra"; expected timeouts, approval, lifecycle$/,
    ],
    [
      'a wrong schemaVersion',
      { schemaVersion: 2, servers: {} },
      /: schemaVersion must be 1$/,
    ],
    [
      'no servers block at all',
      { schemaVersion: 1 },
      /has no "servers"; a config file is \{"schemaVersion": 1, "servers": \{\}\}$/,
    ],
    [
      'a lifecycle typo',
      { schemaVersion: 1, servers: { fs: { type: 'stdio', command: 'node', lifecycle: 'forever' } } },
      /: server "fs"\.lifecycle must be "session" or "run"$/,
    ],
  ]

  for (const [label, body, pattern] of cases) {
    test(`refuses ${label}`, () => {
      expect(refuse(body)).toMatch(pattern)
    })
  }

  test('refuses a file that is not valid JSON, naming the file', () => {
    expect(refuse('{ "schemaVersion": 1, }')).toMatch(/^mcp: ".*mcp\.json" is not valid JSON: /)
  })

  test('an explicit file that does not exist is an empty config, not an error', () => {
    const config = loadMcpConfig({
      workspace: root,
      file: join(root, 'does-not-exist.json'),
      env: {},
    })
    expect(config.servers.size).toBe(0)
    expect(config.files[0]?.read).toBe(false)
  })
})

describe('the environment a server gets', () => {
  test('${env:SET} expands, and ${env:MISSING} is a start error naming the variable', () => {
    const directory = join(root, 'interpolate')
    mkdirSync(directory, { recursive: true })
    const file = join(directory, 'mcp.json')
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          docs: {
            type: 'stdio',
            command: 'node',
            env: { TOKEN: 'Bearer ${env:DOCS_TOKEN}' },
            envAllow: ['PATH'],
          },
        },
      }),
      'utf8',
    )
    const config = loadMcpConfig({ workspace: directory, file, env: {} })
    const spec = config.servers.get('docs')
    expect(spec).toBeDefined()

    const expanded = buildServerEnv(spec!, { DOCS_TOKEN: 'secret', PATH: '/bin' }, 'linux')
    expect(expanded['TOKEN']).toBe('Bearer secret')

    expect(() => buildServerEnv(spec!, { PATH: '/bin' }, 'linux')).toThrow(
      'mcp: server "docs" needs DOCS_TOKEN, which is not set (env.TOKEN)',
    )
  })

  test('secrets in the host environment are not inherited, unless envAllow names them', () => {
    const directory = join(root, 'secrets')
    mkdirSync(directory, { recursive: true })
    const file = join(directory, 'mcp.json')
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          fs: { type: 'stdio', command: 'node' },
          named: {
            type: 'stdio',
            command: 'node',
            envAllow: ['RIVER_API_KEY', 'HOME'],
            env: { Z1_OWN_SETTING: 'kept' },
          },
        },
      }),
      'utf8',
    )
    const config = loadMcpConfig({ workspace: directory, file, env: {} })
    const host = {
      PATH: '/bin',
      RIVER_API_KEY: 'sk-river',
      Z1_GITHUB_TOKEN: 'gh',
      HOME: '/home/x',
      LC_ALL: 'C',
      HTTP_PROXY: 'http://proxy',
    }

    const inherited = buildServerEnv(config.servers.get('fs')!, host, 'linux')
    // The allow-list of `baseProcessEnv` rides along: PATH is always there, and
    // locale and proxy spellings are spelled out in the host module.
    expect(inherited['PATH']).toBeDefined()
    expect(inherited['RIVER_API_KEY']).toBeUndefined()
    expect(inherited['Z1_GITHUB_TOKEN']).toBeUndefined()

    // `envAllow` copies **names** from the host environment, never values.
    const named = buildServerEnv(config.servers.get('named')!, host, 'linux')
    expect(named['RIVER_API_KEY']).toBe('sk-river')
    expect(named['HOME']).toBe('/home/x')
    expect(named['Z1_OWN_SETTING']).toBe('kept')
    expect(named['Z1_GITHUB_TOKEN']).toBeUndefined()
  })

  test('the Windows-only names appear on win32 and nowhere else', () => {
    const directory = join(root, 'windows')
    mkdirSync(directory, { recursive: true })
    const file = join(directory, 'mcp.json')
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 1, servers: { fs: { type: 'stdio', command: 'node' } } }),
      'utf8',
    )
    const spec = loadMcpConfig({ workspace: directory, file, env: {} }).servers.get('fs')
    // Windows spells the same variable in whichever case its parent used, and a
    // plain object copied out of `process.env` is no longer case-insensitive.
    const host = {
      Path: 'C:/Windows',
      SYSTEMROOT: 'C:/Windows',
      programdata: 'C:/ProgramData',
      NOT_ALLOWLISTED: 'nope',
    }
    const windows = buildServerEnv(spec!, host, 'win32')
    expect(windows['SystemRoot']).toBe('C:/Windows')
    expect(windows['ProgramData']).toBe('C:/ProgramData')
    expect(windows['NOT_ALLOWLISTED']).toBeUndefined()
    const linux = buildServerEnv(spec!, host, 'linux')
    expect(linux['SystemRoot']).toBeUndefined()
    expect(linux['ProgramData']).toBeUndefined()
  })
})
