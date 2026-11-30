import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatMessage, ImagePart } from '@z1/node'
import { afterEach, expect, test } from 'vitest'

import { createSessionStore } from '../src/index.ts'

const created: string[] = []

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'z1-session-image-'))
  created.push(dir)
  return dir
}

const PART: ImagePart = {
  kind: 'image',
  mime: 'image/png',
  digest: 'a'.repeat(64),
  bytes: 319_488,
  width: 1440,
  height: 900,
  name: 'shot.png',
}

/**
 * A transcript row keeps its images across a reopen.
 *
 * `replayEvents` drops a message whose `content` is not a string, which is the
 * reason a part is a sibling field and not a content union: with parts inside
 * `content`, an image-only turn would come back as nothing at all.
 */
test('an image message survives a reopen, including an empty content', () => {
  const cwd = tempDir()
  const store = createSessionStore({ cwd, env: {} })
  const session = store.create({
    cwd,
    model: { provider: 'river', model: 'deepseek-ai/test' },
    contextWindow: 131_072,
    maxSteps: 64,
  })

  const withWords: ChatMessage = { role: 'user', content: 'why is this red?', parts: [PART] }
  const imageOnly: ChatMessage = { role: 'user', content: '', parts: [PART] }
  store.appendTurn(session.meta.id, [
    { role: 'system', content: 'be brief' },
    withWords,
    { role: 'assistant', content: 'it is a warning' },
    imageOnly,
  ])

  // A second store over the same directory is what a reopened session is.
  const reopened = createSessionStore({ cwd, env: {} }).load(session.meta.id)
  expect(reopened.messages).toHaveLength(3)
  expect(reopened.messages[0]?.parts).toEqual([PART])
  expect(reopened.messages[0]?.content).toBe('why is this red?')
  // An image with no words is a message, not an empty one to be dropped.
  expect(reopened.messages[2]?.content).toBe('')
  expect(reopened.messages[2]?.parts).toEqual([PART])
  // The row a surface prints is not stored; it is rebuilt from the part.
  expect(reopened.messages[1]?.parts).toBeUndefined()
})
