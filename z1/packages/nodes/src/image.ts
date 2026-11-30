/**
 * The one node that turns a tool result into message parts.
 *
 * `image.read` answers `{ image, text }`: the text row every surface prints and
 * the part a provider sends. Two readers want different halves of that — the
 * transcript row wants the text, the message wants the part — so the split
 * happens once, in a node, instead of inside `z1.ctx.clip` (which owns text and
 * must never see bytes) or inside `z1.core.message` (which must not guess).
 *
 * Everything that is not an image result passes through **unchanged**: a string
 * stays a string and an object stays an object, so the clip node in front of
 * this one sees exactly what it saw before this node existed.
 *
 * @module @z1/nodes/image
 */

import { z } from 'zod'
import { defineNode, type NodeDefinition } from '@z1/node'
import {
  asJson,
  dataPort,
  flowPort,
  inputValues,
  isRecord,
  jsonValue,
  messagePartSchema,
  NODE_VERSION,
} from './shared.ts'

const parts = defineNode({
  id: 'z1.image.parts',
  version: NODE_VERSION,
  title: 'Image parts',
  description:
    'Splits a tool result into its text and the image parts it carries; any other value passes through as text with no parts.',
  category: 'image',
  config: z.object({}),
  defaultConfig: {},
  inputs: [flowPort('in'), dataPort('value', jsonValue)],
  outputs: [
    dataPort('text', jsonValue),
    dataPort('parts', z.array(messagePartSchema)),
    flowPort('out'),
  ],
  execute: async (ctx) => {
    const value = inputValues(ctx.input)['value']
    if (isRecord(value) && isRecord(value['image'])) {
      return {
        // `text` may be absent on a hand-written value; the row is then empty
        // rather than a JSON dump of the part.
        text: value['text'] ?? '',
        parts: [value['image']],
        out: true,
      }
    }
    return { text: asJson(value ?? null), parts: [], out: true }
  },
})

export const imageNodes: readonly NodeDefinition[] = [parts]
export { parts as imageParts }
