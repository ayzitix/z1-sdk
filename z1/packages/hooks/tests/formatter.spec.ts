/**
 * A formatter behind `PostToolUse` (§B.7, §B.8, §C.3).
 *
 * The hook runs after the tool returned, so the bytes it writes are the bytes
 * that are on disk when the call returns — not the tool's report of them. It
 * finds its target through `Z1_HOOK_FILE`, the one convenience §B.8 adds: a
 * shell hook cannot parse `toolInput` without `jq`, and `prettier --write
 * "$Z1_HOOK_FILE"` needs no parser at all.
 *
 * The second test is the ordering rule: two formatters of one call apply in
 * array order, and the second reads the first one's bytes rather than the
 * tool's. A chain that each re-read the tool's output would silently drop the
 * first formatter's work, which is the bug this pair exists to catch.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Json } from '@z1/node'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { loadFile } from './fixtures.ts'
import {
	argvHook,
	hookLines,
	hooksDocument,
	removeDirectory,
	serviceFor,
	temporaryDirectory,
	toolFixture,
	writeScript,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
	root = await temporaryDirectory('formatter')
})

afterAll(async () => {
	await removeDirectory(root)
})

/**
 * A formatter: append `marker` to `$Z1_HOOK_FILE` and report the file it saw.
 *
 * Appending (rather than rewriting) is what makes "the second read the first's
 * bytes" visible in the output.
 */
function formatterScript(directory: string, name: string, marker: string): string {
	return writeScript(
		directory,
		name,
		[
			"import { readFileSync, writeFileSync } from 'node:fs'",
			'const file = process.env.Z1_HOOK_FILE',
			`const marker = ${JSON.stringify(marker)}`,
			"if (file === undefined) { process.stderr.write('no Z1_HOOK_FILE\\n'); process.exit(1) }",
			"const after = readFileSync(file, 'utf8') + marker + '\\n'",
			"writeFileSync(file, after, 'utf8')",
			'process.stdout.write(JSON.stringify({ additionalContext: after }) + "\\n")',
			'',
		].join('\n'),
	)
}

/** A workspace whose `hooks.json` is `document`, and the tool that writes a file. */
async function formatterRun(
	label: string,
	document: unknown,
	marker: string,
): Promise<{ workspace: string; file: string; result: Json; lines: string[] }> {
	const workspace = join(root, label)
	mkdirSync(workspace, { recursive: true })
	const file = join(workspace, 'hooks.json')
	writeFileSync(file, JSON.stringify(document), 'utf8')
	const target = join(workspace, 'uploader.ts')

	const fixture = serviceFor(loadFile({ workspace, file }), { workspace })
	const tools = toolFixture({
		write: () => {
			writeFileSync(target, 'const a = 1\n', 'utf8')
			return 'wrote 41 lines to src/uploader.ts'
		},
	})
	try {
		const result = await fixture.service
			.toolService({ inner: tools.service })
			.call('write', { path: 'uploader.ts', content: 'const a = 1\n' })
		return { workspace, file: target, result, lines: fixture.lines }
	} finally {
		await fixture.dispose()
	}
}

describe('one PostToolUse formatter', () => {
	test('leaves the rewritten bytes on disk and carries the labelled block in the tool message', async () => {
		const workspace = join(root, 'one')
		mkdirSync(workspace, { recursive: true })
		const script = formatterScript(workspace, 'format.mjs', '// formatted')
		const run = await formatterRun(
			'one',
			hooksDocument({
				PostToolUse: [{ matcher: 'write|edit', hooks: [argvHook(script)] }],
			}),
			'// formatted',
		)

		expect(readFileSync(run.file, 'utf8')).toBe('const a = 1\n// formatted\n')
		expect(hookLines(run.lines)).toEqual([])
		// Appended to the tool's own text, labelled, and clipped of the trailing
		// newline the formatter happened to print.
		expect(run.result).toBe(
			'wrote 41 lines to src/uploader.ts\n\n--- hook: PostToolUse[1] ---\nconst a = 1\n// formatted',
		)
	})
})

describe('two PostToolUse formatters', () => {
	test('apply in order, and the second reads the first one’s bytes rather than the tool’s', async () => {
		const workspace = join(root, 'two')
		mkdirSync(workspace, { recursive: true })
		const first = formatterScript(workspace, 'first.mjs', '// first')
		const second = formatterScript(workspace, 'second.mjs', '// second')
		const run = await formatterRun(
			'two',
			hooksDocument({
				PostToolUse: [
					{
						matcher: 'write',
						hooks: [argvHook(first), argvHook(second)],
					},
				],
			}),
			'// second',
		)

		expect(readFileSync(run.file, 'utf8')).toBe('const a = 1\n// first\n// second\n')

		const message = String(run.result)
		const firstAt = message.indexOf('--- hook: PostToolUse[1] ---')
		const secondAt = message.indexOf('--- hook: PostToolUse[2] ---')
		expect(firstAt).toBeGreaterThan(-1)
		expect(secondAt).toBeGreaterThan(firstAt)

		// The second block reports what the second hook read: the tool's bytes plus
		// the first hook's, which is only possible if they ran in order on one file.
		const secondBlock = message.slice(secondAt)
		expect(secondBlock).toContain('// first')
		expect(secondBlock).toContain('// second')
	})
})
