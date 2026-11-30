/**
 * One child, one `LanguageService` per project, and the counters that make "one
 * parse, not two" assertable without a stopwatch (test 19 of §G).
 *
 * A monorepo touched across packages must not grow a service per file, so the
 * child keeps an LRU of four projects and re-parses a config only when the file
 * is new or the config's mtime moved (§D.1). The three assertions below are the
 * whole cache story of §D.2: the second check of an unchanged file adds no parse
 * and no service, and a touched `tsconfig.json` adds exactly one.
 *
 * @module tests/protocol
 */

import { utimesSync } from 'node:fs'
import { statSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import { createLsp, type LspEngine } from '../src/index.js'

// A real compiler child, a real temp workspace and a real program build per
// fixture: a machine running the whole suite in parallel makes one check several
// times slower than it is alone, and the assertion is about bytes, not speed.
vi.setConfig({ testTimeout: 60_000 })
import {
	FIXTURE_ENV, TSCONFIG, makeWorkspace, removeWorkspace, typeScriptDir } from './helpers.js'

let root: string
let engine: LspEngine

beforeAll(async () => {
	root = await makeWorkspace({
		'a/tsconfig.json': TSCONFIG,
		'a/src/one.ts': "const one: number = 'x'\nexport {}\n",
		'b/tsconfig.json': TSCONFIG,
		'b/src/two.ts': "const two: number = 'y'\nexport {}\n",
	})
	engine = createLsp({ workspace: root, env: FIXTURE_ENV, log: () => undefined, typescript: typeScriptDir() })
})

afterAll(async () => {
	await engine.dispose()
	await removeWorkspace(root)
})

test('19 · two projects keep two services, an unchanged check adds nothing, and a touched config re-parses once', async () => {
	const one = join(root, 'a', 'src', 'one.ts')
	const two = join(root, 'b', 'src', 'two.ts')

	const first = await engine.check({ file: one })
	const second = await engine.check({ file: two })
	expect(first.status).toBe('ok')
	expect(second.status).toBe('ok')
	if (first.status === 'ok') expect(first.project).toBe(join(root, 'a', 'tsconfig.json'))
	if (second.status === 'ok') expect(second.project).toBe(join(root, 'b', 'tsconfig.json'))

	const afterBoth = await engine.workerStatus()
	expect(afterBoth?.projects).toHaveLength(2)
	expect(afterBoth?.parses).toBe(2)
	expect(afterBoth?.checks).toBe(2)

	// The same file again: the service is the cache, so nothing is parsed.
	await engine.check({ file: one })
	const again = await engine.workerStatus()
	expect(again?.projects).toHaveLength(2)
	expect(again?.parses).toBe(2)
	expect(again?.checks).toBe(3)

	// A config whose mtime moved is re-parsed on the next check, exactly once.
	const config = join(root, 'a', 'tsconfig.json')
	const later = new Date(statSync(config).mtimeMs + 5_000)
	utimesSync(config, later, later)
	await engine.check({ file: one })
	const touched = await engine.workerStatus()
	expect(touched?.parses).toBe(3)
	expect(touched?.projects).toHaveLength(2)
})
