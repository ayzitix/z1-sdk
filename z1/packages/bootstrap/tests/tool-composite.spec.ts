import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModuleStore, type ModuleManifest } from '@z1/module'
import type { Json, ToolSchema } from '@z1/node'
import type { ToolService } from '@z1/runtime'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { createRuntime, loadRuntimeConfig, type Runtime } from '../src/index.ts'
import { composeToolService, type ToolServiceMember } from '../src/tool-composite.ts'

/** A log sink shaped like `ModuleServiceLog`, keeping level + message. */
function recorder(): { log: (level: string, message: string) => void; lines: string[] } {
  const lines: string[] = []
  return { lines, log: (level, message) => lines.push(`${level} ${message}`) }
}

function schema(name: string): ToolSchema {
  return { name, description: `${name} tool`, parameters: { type: 'object' } }
}

/** A member whose `list()` returns `names` and whose `call()` echoes its id. */
function member(
  moduleId: string,
  version: string,
  names: readonly string[],
  options: { rejectList?: Error; tools?: ToolService } = {},
): ToolServiceMember {
  const instance: ToolService =
    options.tools ??
    ({
      async list() {
        if (options.rejectList !== undefined) throw options.rejectList
        return names.map(schema)
      },
      async call(name: string, args: Json) {
        return { by: moduleId, name, args }
      },
    } satisfies ToolService)
  return { moduleId, version, instance }
}

describe('tool-service composition', () => {
  test('list() concatenates members in candidate order and call() routes by owner', async () => {
    const names: string[] = []
    const { log } = recorder()
    const tools = composeToolService(
      [member('com.a', '1.0.0', ['read', 'write']), member('com.b', '1.0.0', ['web.search'])],
      log,
    )

    expect((await tools.list()).map((tool) => tool.name)).toEqual(['read', 'write', 'web.search'])
    names.push(...(await tools.list()).map((tool) => tool.name))
    expect(names).toEqual(['read', 'write', 'web.search'])

    expect(await tools.call('read', { path: '/' })).toEqual({
      by: 'com.a',
      name: 'read',
      args: { path: '/' },
    })
    expect(await tools.call('web.search', { q: 'z1' })).toEqual({
      by: 'com.b',
      name: 'web.search',
      args: { q: 'z1' },
    })
  })

  test('call() before list() builds the same routing table', async () => {
    const { log } = recorder()
    const tools = composeToolService([member('com.a', '1.0.0', ['read'])], log)
    expect(await tools.call('read', {})).toEqual({ by: 'com.a', name: 'read', args: {} })
  })

  test('mutations route to the member that owns the name', async () => {
    const { log } = recorder()
    const declaring: ToolService = {
      async list() {
        return [schema('write')]
      },
      async call(name: string, args: Json) {
        return { by: 'com.a', name, args }
      },
      async mutations(name: string, args: Json) {
        if (name !== 'write') return []
        const path = String((args as Record<string, Json>)['path'] ?? '')
        return [{ path, op: 'write' as const }]
      },
    }
    const silent: ToolService = {
      async list() {
        return [schema('web.search')]
      },
      async call(name: string, args: Json) {
        return { by: 'com.b', name, args }
      },
    }
    const tools = composeToolService(
      [
        member('com.a', '1.0.0', ['write'], { tools: declaring }),
        member('com.b', '1.0.0', ['web.search'], { tools: silent }),
      ],
      log,
    )

    expect(await tools.mutations?.('write', { path: 'src/a.ts' })).toEqual([
      { path: 'src/a.ts', op: 'write' },
    ])
    // The second member declares nothing, and neither does a name no member
    // owns: the composite repeats the owner's answer instead of inventing one.
    expect(await tools.mutations?.('web.search', { q: 'z1' })).toEqual([])
    expect(await tools.mutations?.('nobody', {})).toEqual([])
  })

  test('a composite of members that declare nothing declares nothing', () => {
    const { log } = recorder()
    const tools = composeToolService([member('com.a', '1.0.0', ['read'])], log)
    expect(tools.mutations).toBeUndefined()
  })

  test('an unknown name throws the tools-shaped error', async () => {
    const { log } = recorder()
    const tools = composeToolService([member('com.a', '1.0.0', ['read'])], log)
    await expect(tools.call('nope', {})).rejects.toThrow('unknown tool "nope"')
  })

  test('a duplicate name keeps the first member, warns, and does not throw', async () => {
    const { log, lines } = recorder()
    const tools = composeToolService(
      [member('com.a', '1.0.0', ['read']), member('com.b', '2.0.0', ['read', 'web.search'])],
      log,
    )

    expect((await tools.list()).map((tool) => tool.name)).toEqual(['read', 'web.search'])
    expect(await tools.call('read', {})).toEqual({ by: 'com.a', name: 'read', args: {} })
    expect(lines).toContain(
      'warn service tools: duplicate tool "read" from com.b@2.0.0 ignored, keeps com.a@1.0.0',
    )
  })

  test("one member's list() rejection does not hide the others", async () => {
    const { log, lines } = recorder()
    const tools = composeToolService(
      [
        member('com.broken', '1.0.0', [], { rejectList: new Error('worker died') }),
        member('com.good', '1.0.0', ['web.search']),
      ],
      log,
    )

    expect((await tools.list()).map((tool) => tool.name)).toEqual(['web.search'])
    expect(await tools.call('web.search', {})).toEqual({ by: 'com.good', name: 'web.search', args: {} })
    await expect(tools.call('anything-else', {})).rejects.toThrow('unknown tool "anything-else"')
    expect(lines.some((line) => line.includes('com.broken@1.0.0') && line.includes('worker died'))).toBe(
      true,
    )
  })

  test('every member failing propagates the first error', async () => {
    const { log } = recorder()
    const tools = composeToolService(
      [
        member('com.one', '1.0.0', [], { rejectList: new Error('first failure') }),
        member('com.two', '1.0.0', [], { rejectList: new Error('second failure') }),
      ],
      log,
    )
    await expect(tools.list()).rejects.toThrow('first failure')
  })
})

// --- end to end through the composition root -----------------------------

let root: string
const runtimes: Runtime[] = []

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'z1-tool-composite-'))
})

afterAll(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  await rm(root, { recursive: true, force: true })
})

async function install(
  storeRoot: string,
  options: { id: string; version: string; services: NonNullable<ModuleManifest['services']>; code: string },
): Promise<void> {
  const source = await mkdtemp(join(root, 'src-'))
  const manifest: ModuleManifest = {
    schemaVersion: 1,
    id: options.id,
    version: options.version,
    title: options.id,
    license: 'MIT',
    engines: { z1: '>=0.1.0' },
    entry: 'index.js',
    nodes: [],
    services: options.services,
  }
  await writeFile(join(source, 'manifest.json'), JSON.stringify(manifest, null, 2))
  await writeFile(join(source, 'index.js'), options.code)
  const store = new ModuleStore(storeRoot)
  store.propose(source)
  store.approve(options.id, options.version)
  store.activate(options.id, options.version)
}

/** A host-mode tools service exposing `names`; `call` echoes the module id. */
function toolsModule(id: string, names: readonly string[]): string {
  return `export const services = {
  tools() {
    return {
      async list() {
        return ${JSON.stringify(names.map((name) => schema(name)))}
      },
      async call(name, args) {
        return { by: ${JSON.stringify(id)}, name, args }
      },
    }
  },
}
`
}

/**
 * A host-mode tools service whose `write` declares the path it changes, the way
 * `z1-tools` does, and writes it through the workspace it was started with.
 */
function writeToolsModule(): string {
  return `import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const services = {
  tools(context) {
    return {
      async list() {
        return [${JSON.stringify(schema('write'))}]
      },
      async mutations(name, args) {
        if (name !== 'write') return []
        return [{ path: String(args.path ?? ''), op: 'write' }]
      },
      async call(name, args) {
        const path = String(args.path ?? '')
        await writeFile(join(context.workspace, path), String(args.content ?? ''), 'utf8')
        return 'wrote ' + path
      },
    }
  },
}
`
}

async function makeRuntime(
  modulesPath: string,
  options: { workspace?: string; env?: Record<string, string | undefined> } = {},
): Promise<Runtime> {
  const workspace = options.workspace ?? root
  const runtime = await createRuntime(
    loadRuntimeConfig({
      cwd: workspace,
      // This suite pins how module tools compose, not the host decorators: with
      // `tool.create` or installed tools on by default they would add a name to
      // every assertion here and stand between the run and the module instance.
      env: { Z1_TOOL_CREATOR: '0', Z1_INSTALLED_TOOLS: '0', ...options.env },
      overrides: {
        dbPath: join(root, `runs-${randomUUID()}.db`),
        graphsPath: join(workspace, 'graphs'),
        modulesPath,
        useServiceModules: true,
      },
    }),
  )
  runtimes.push(runtime)
  return runtime
}

describe('tool composition in a run', () => {
  test('two tools modules reach the run as one service', async () => {
    const modulesPath = join(root, 'store-two-tools')
    await install(modulesPath, {
      id: 'com.example.fs-tools',
      version: '1.0.0',
      services: [{ id: 'tools', kind: 'tools', trusted: true }],
      code: toolsModule('com.example.fs-tools', ['read', 'write']),
    })
    await install(modulesPath, {
      id: 'com.example.web-tools',
      version: '0.1.0',
      services: [{ id: 'tools', kind: 'tools', trusted: true }],
      code: toolsModule('com.example.web-tools', ['web.search', 'web.status']),
    })

    const written: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    })
    const runtime = await makeRuntime(modulesPath)
    const handle = await runtime.beginRun({ approval: { request: async () => 'allowed-once' } })
    spy.mockRestore()

    try {
      const names = (await handle.services.tools.list()).map((tool) => tool.name)
      // The composite's own order, then the always-on `env.keys` the runtime
      // wraps every run's inventory with (`packages/env-keys`).
      expect(names).toEqual(['read', 'write', 'web.search', 'web.status', 'lsp.diagnostics', 'env.keys'])
      expect(await handle.services.tools.call('web.search', { q: 'z1' })).toEqual({
        by: 'com.example.web-tools',
        name: 'web.search',
        args: { q: 'z1' },
      })
      expect(written.join('')).toContain(
        'service tools composed from com.example.fs-tools@1.0.0, com.example.web-tools@0.1.0',
      )
    } finally {
      await handle.dispose()
    }
  })

  /**
   * The shipped shape: two tools providers become one composite, under the lsp,
   * `env.keys`, MCP and checkpoint decorators. Dropping the declaration here makes
   * the composite promise to change nothing: the decorator above sees no paths,
   * the store is never created, and no rewind history exists.
   */
  test('two tools providers checkpoint an allowed write through the composite', async () => {
    const workspace = join(root, 'store-composed-checkpoints')
    const source = 'export const value = 1\n'
    await mkdir(join(workspace, 'src'), { recursive: true })
    await writeFile(join(workspace, 'src', 'a.ts'), source, 'utf8')
    const modulesPath = join(workspace, 'modules')
    await install(modulesPath, {
      id: 'com.example.fs-tools',
      version: '1.0.0',
      services: [{ id: 'tools', kind: 'tools', trusted: true }],
      code: writeToolsModule(),
    })
    await install(modulesPath, {
      id: 'com.example.web-tools',
      version: '0.1.0',
      services: [{ id: 'tools', kind: 'tools', trusted: true }],
      code: toolsModule('com.example.web-tools', ['web.search']),
    })

    const runtime = await makeRuntime(modulesPath, {
      workspace,
      env: { Z1_CHECKPOINT_KEY: join(root, 'composed-checkpoint.key') },
    })
    const handle = await runtime.beginRun({
      runId: 'run_composed',
      approval: { request: async () => 'allowed-once' },
    })
    try {
      expect(
        await handle.services.tools.call('write', { path: 'src/a.ts', content: 'changed\n' }),
      ).toBe('wrote src/a.ts')

      const store = join(workspace, '.z1', 'checkpoints')
      const index = JSON.parse(await readFile(join(store, 'index.json'), 'utf8')) as {
        entries?: Record<string, unknown>[]
      }
      expect(index.entries).toHaveLength(1)
      expect(index.entries?.[0]).toMatchObject({
        tool: 'write',
        session: 'local',
        runId: 'run_composed',
        state: 'committed',
        files: 1,
        paths: ['src/a.ts'],
      })

      // The bytes from before the call: a capture taken after dispatch would
      // hold `changed\n`, and a dropped declaration would hold no store at all.
      const manifest = JSON.parse(await readFile(join(store, 'local', '1', 'manifest.json'), 'utf8')) as {
        files?: Record<string, unknown>[]
      }
      const blob = String(manifest.files?.[0]?.['blob'] ?? '')
      expect(blob).not.toBe('')
      expect(await readFile(join(store, 'blobs', blob.slice(0, 2), blob), 'utf8')).toBe(source)
      expect(await readFile(join(workspace, 'src', 'a.ts'), 'utf8')).toBe('changed\n')
    } finally {
      await handle.dispose()
    }
  })

  test('a single tools module is used as-is under the always-on env.keys', async () => {
    const modulesPath = join(root, 'store-one-tools')
    const key = `tools-${randomUUID()}`
    await install(modulesPath, {
      id: 'com.example.solo-tools',
      version: '1.0.0',
      services: [{ id: 'tools', kind: 'tools', trusted: true }],
      code: `globalThis.__z1ToolInstances ??= {}
export const services = {
  tools() {
    const instance = {
      async list() {
        return [${JSON.stringify(schema('solo'))}]
      },
      async call(name, args) {
        return { name, args }
      },
    }
    globalThis.__z1ToolInstances[${JSON.stringify(key)}] = instance
    return instance
  },
}
`,
    })
    const runtime = await makeRuntime(modulesPath)
    const handle = await runtime.beginRun({ approval: { request: async () => 'allowed-once' } })
    try {
      // One module is not re-composed: its own tool is listed first, unchanged,
      // and a call lands on the instance the module made — that instance's
      // `call` answers `{ name, args }`, where the built-in mock would add `ok`.
      // `env.keys` is the decorator the runtime composes over every run's
      // inventory, so the run's service is that instance plus one tool.
      const listed = await handle.services.tools.list()
      expect(listed.map((tool) => tool.name)).toEqual(['solo', 'lsp.diagnostics', 'env.keys'])
      expect(listed[0]).toEqual(schema('solo'))
      expect(await handle.services.tools.call('solo', { a: 1 })).toEqual({
        name: 'solo',
        args: { a: 1 },
      })
    } finally {
      await handle.dispose()
    }
  })

  test('no tools module keeps the built-in mock service', async () => {
    const modulesPath = join(root, 'store-no-tools')
    const runtime = await makeRuntime(modulesPath)
    const handle = await runtime.beginRun({ approval: { request: async () => 'allowed-once' } })
    try {
      expect((await handle.services.tools.list()).map((tool) => tool.name)).toEqual([
        'lsp.diagnostics',
        'env.keys',
      ])
      expect(await handle.services.tools.call('anything', { a: 1 })).toEqual({
        ok: true,
        name: 'anything',
        args: { a: 1 },
      })
    } finally {
      await handle.dispose()
    }
  })

  test('non-tools kinds keep the highest-version single choice', async () => {
    const modulesPath = join(root, 'store-llm-versions')
    const llm = (id: string, content: string): string => `export const services = {
  llm() {
    return {
      async chat() {
        return {
          message: { role: 'assistant', content: ${JSON.stringify(`${content}: hello`)} },
          toolCalls: [],
          stopReason: 'stop',
        }
      },
    }
  },
}
`
    await install(modulesPath, {
      id: 'com.example.old-llm',
      version: '1.0.0',
      services: [{ id: 'llm', kind: 'llm', trusted: true }],
      code: llm('com.example.old-llm', 'old'),
    })
    await install(modulesPath, {
      id: 'com.example.new-llm',
      version: '2.0.0',
      services: [{ id: 'llm', kind: 'llm', trusted: true }],
      code: llm('com.example.new-llm', 'new'),
    })

    const runtime = await makeRuntime(modulesPath)
    const handle = await runtime.beginRun({ approval: { request: async () => 'allowed-once' } })
    try {
      const result = await handle.services.llm.chat({
        model: { provider: 'mock', model: 'mock-1' },
        messages: [{ role: 'user', content: 'hello' }],
      })
      expect(result.message.content).toBe('new: hello')
    } finally {
      await handle.dispose()
    }
  })
})
