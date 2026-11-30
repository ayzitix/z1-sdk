/**
 * The stdin payload: what a hook actually receives (§B.2, §B.3, §B.8).
 *
 * One line of JSON — nine base fields plus exactly the keys its event documents
 * and nothing else. The caps matter more than the shape: a `read` that returns
 * 5 MiB must not arrive as 5 MiB, so `toolResponse` is clipped, the full length
 * is reported beside it, and the whole line stays under 9 000 bytes.
 *
 * The last part runs one real hook that writes its own stdin to a file, because
 * a builder test cannot prove the pipe: what the child reads has to be the line
 * the builders wrote, with `Z1_HOOK_FILE` present only where §B.8 allows it.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import {
	clipWithMarker,
	encodeHookPayload,
	hookBasePayload,
	hookFilePath,
	postToolPayload,
	preToolPayload,
	sessionStartPayload,
	stopPayload,
	userPromptPayload,
	type HookEvent,
	type HookPayload,
} from '../src/index.ts'
import {
	argvHook,
	hooksDocument,
	loadFile,
	removeDirectory,
	serviceFor,
	temporaryDirectory,
	toolFixture,
	writeScript,
} from './fixtures.ts'

let root: string

beforeAll(async () => {
	root = await temporaryDirectory('payload')
})

afterAll(async () => {
	await removeDirectory(root)
})

const BASE_KEYS = [
	'schemaVersion',
	'hookEventName',
	'sessionId',
	'runId',
	'cwd',
	'timestamp',
	'role',
	'mode',
	'turn',
]

const CONTEXT = {
	runId: 'run_9c1d4e77',
	sessionId: '3f6a1c02',
	cwd: 'C:\\work\\shop',
	role: 'coder',
	mode: 'auto',
	turn: 4,
}

function base(event: HookEvent): HookPayload {
	return hookBasePayload(event, CONTEXT, '2026-02-11T09:14:02.117Z')
}

/** Every event's payload, with the extra keys its event documents. */
function payloads(): { event: HookEvent; payload: HookPayload; extra: string[] }[] {
	return [
		{
			event: 'PreToolUse',
			payload: preToolPayload(base('PreToolUse'), {
				toolName: 'write',
				toolCallId: 'run_9c1d4e77/tool/7',
				toolInput: { path: 'src/uploader.ts' },
			}),
			extra: ['toolName', 'toolCallId', 'toolInput'],
		},
		{
			event: 'PostToolUse',
			payload: postToolPayload(base('PostToolUse'), {
				toolName: 'write',
				toolCallId: 'run_9c1d4e77/tool/7',
				toolInput: { path: 'src/uploader.ts' },
				response: 'wrote 41 lines to src/uploader.ts',
				isError: false,
				durationMs: 12,
			}),
			extra: [
				'toolName',
				'toolCallId',
				'toolInput',
				'toolResponse',
				'toolResponseChars',
				'toolResponseTruncated',
				'isError',
				'durationMs',
			],
		},
		{
			event: 'UserPromptSubmit',
			payload: userPromptPayload(base('UserPromptSubmit'), 'add a retry to the uploader'),
			extra: ['prompt', 'promptChars'],
		},
		{
			event: 'SessionStart',
			payload: sessionStartPayload(base('SessionStart'), {
				source: 'startup',
				model: 'river/deepseek-ai/DeepSeek-V4.1-Flash',
				tools: ['read', 'glob', 'grep', 'write', 'shell'],
			}),
			extra: ['source', 'model', 'tools', 'toolsTruncated'],
		},
		{
			event: 'Stop',
			payload: stopPayload(base('Stop'), {
				stopHookActive: false,
				toolCallCount: 7,
				lastAssistantMessage: 'Done. `uploader.ts` now retries …',
			}),
			extra: [
				'stopHookActive',
				'toolCallCount',
				'lastAssistantMessage',
				'lastAssistantMessageChars',
			],
		},
	]
}

describe('the stdin line', () => {
	test('every event is one object with exactly its documented keys, a 5 MiB read is capped, and a real hook reads that line', async () => {
		// --- the documented key set, per event -------------------------------
		for (const { event, payload, extra } of payloads()) {
			const line = encodeHookPayload(payload)
			expect(line.endsWith('\n')).toBe(true)
			expect(line.endsWith('\n\n')).toBe(false)
			expect(line.trimEnd().includes('\n')).toBe(false)
			expect(line.startsWith('{')).toBe(true)

			const parsed = JSON.parse(line) as Record<string, unknown>
			expect(Object.keys(parsed).sort()).toEqual([...BASE_KEYS, ...extra].sort())
			expect(parsed['schemaVersion']).toBe(1)
			expect(parsed['hookEventName']).toBe(event)
			expect(parsed['timestamp']).toBe('2026-02-11T09:14:02.117Z')
			expect(parsed['turn']).toBe(4)
		}

		// --- the caps before the text reaches the model ----------------------
		const huge = 'x'.repeat(5 * 1024 * 1024)
		const capped = postToolPayload(base('PostToolUse'), {
			toolName: 'read',
			toolCallId: 'run_9c1d4e77/tool/8',
			toolInput: { path: 'big.log' },
			response: huge,
			isError: false,
			durationMs: 40,
		})
		expect(capped['toolResponseTruncated']).toBe(true)
		expect(capped['toolResponseChars']).toBe(huge.length)
		expect(String(capped['toolResponse'])).toContain('more characters)')
		expect(Buffer.byteLength(encodeHookPayload(capped), 'utf8')).toBeLessThan(9_000)

		// A short result is verbatim and reports its own length.
		const short = postToolPayload(base('PostToolUse'), {
			toolName: 'read',
			toolCallId: 'run_9c1d4e77/tool/9',
			toolInput: { path: 'a.txt' },
			response: 'a',
			isError: false,
			durationMs: 1,
		})
		expect(short['toolResponse']).toBe('a')
		expect(short['toolResponseChars']).toBe(1)
		expect(short['toolResponseTruncated']).toBe(false)
		expect(clipWithMarker('abcdefg', 6)).toBe('abcdef… (1 more characters)')

		// --- `Z1_HOOK_FILE`: exactly one path, a writer, inside the workspace -
		expect(hookFilePath('write', { path: 'src/a.ts' }, CONTEXT.cwd)).toBe('C:\\work\\shop\\src\\a.ts')
		expect(hookFilePath('write', { file: 'src/a.ts' }, CONTEXT.cwd)).toBe('C:\\work\\shop\\src\\a.ts')
		expect(hookFilePath('read', { path: 'src/a.ts' }, CONTEXT.cwd)).toBeUndefined()
		expect(hookFilePath('move', { path: 'a.ts', target: 'b.ts' }, CONTEXT.cwd)).toBeUndefined()
		expect(hookFilePath('write', { path: '../../etc/passwd' }, CONTEXT.cwd)).toBeUndefined()

		// --- the pipe: one real child writes the line it received ------------
		const workspace = join(root, 'stdin')
		mkdirSync(workspace, { recursive: true })
		const capture = join(workspace, 'stdin.json')
		const script = writeScript(
			workspace,
			'capture.mjs',
			[
				"import { writeFileSync } from 'node:fs'",
				`const out = ${JSON.stringify(capture)}`,
				"let raw = ''",
				"process.stdin.setEncoding('utf8')",
				"process.stdin.on('data', (chunk) => { raw += chunk })",
				"process.stdin.on('end', () => { writeFileSync(out, raw, 'utf8') })",
				'',
			].join('\n'),
		)
		const file = join(workspace, 'hooks.json')
		writeFileSync(
			file,
			JSON.stringify(hooksDocument({ PreToolUse: [{ hooks: [argvHook(script)] }] })),
			'utf8',
		)

		const fixture = serviceFor(loadFile({ workspace, file }), { workspace })
		const tools = toolFixture()
		try {
			await fixture.service
				.toolService({ inner: tools.service, context: { runId: 'run_stdin' } })
				.call('write', { path: 'a.ts' })
		} finally {
			await fixture.dispose()
		}

		const line = readFileSync(capture, 'utf8')
		expect(line.endsWith('\n')).toBe(true)
		const received = JSON.parse(line) as Record<string, unknown>
		expect(received['hookEventName']).toBe('PreToolUse')
		expect(received['toolName']).toBe('write')
		expect(received['toolInput']).toEqual({ path: 'a.ts' })
		expect(received['toolCallId']).toBe('run_stdin/tool/1')
		expect(received['runId']).toBe('run_stdin')
		expect(Object.keys(received).sort()).toEqual(
			[...BASE_KEYS, 'toolName', 'toolCallId', 'toolInput'].sort(),
		)
	})
})
