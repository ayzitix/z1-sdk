/**
 * The numbers and the one check every layer of an attachment shares.
 *
 * A cap copied into the host, the prompt and the tool would drift the first
 * time one of them changed, so the three numbers live here: the host enforces
 * the per-image one while reading bytes, the SDK enforces the count and the
 * total on a run's seed, and the tool quotes them in prose. The vision table
 * lives here for the same reason — the provider adapter, the console's
 * pre-check and the mock provider must answer the same question the same way.
 *
 * @module @z1/node/image
 */

import type { ImageMime, MessagePart } from './types.ts'

const MIB = 1024 * 1024

/** Raw bytes one image may have. A 12 MP phone JPEG fits; a 12 MB PNG does not. */
export const MAX_IMAGE_BYTES = 4 * MIB

/**
 * Images one message may carry. A turn's seed is exactly one user message, so
 * this is also the per-turn cap; more pictures than this is a turn that should
 * describe them in text.
 */
export const MAX_IMAGES_PER_TURN = 4

/** Raw bytes of every image in one message together. */
export const MAX_TURN_IMAGE_BYTES = 8 * MIB

/**
 * Longest side an image may declare, in pixels.
 *
 * Equal to the largest side mainstream decoders accept, so a file this module
 * admits is one a browser or a phone can also open. z1 never decodes, which
 * means an oversized declaration costs this process nothing and costs whatever
 * *does* decode it everything: the picture is stored verbatim and forwarded, so
 * a 2^31-1 x 2^31-1 header would be a decompression bomb hand-delivered to the
 * provider. The header is untrusted data like any other, and this is the bound
 * that makes it harmless.
 */
export const MAX_IMAGE_SIDE = 16_384

/**
 * Most pixels one image may declare: 50 MP.
 *
 * Above a 45 MP camera and an 8K frame, far below anything a screenshot or a
 * phone produces, and it bounds `width * height` even when each side alone is
 * inside {@link MAX_IMAGE_SIDE} (16384 x 16384 is 268 MP).
 */
export const MAX_IMAGE_PIXELS = 50_000_000

/** The formats a part may carry, in the order the refusals name them. */
export const IMAGE_MIMES: readonly ImageMime[] = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]

/**
 * Name patterns for models that accept images, lowercase; `*` matches any run
 * of characters, so a trailing `*` is a prefix match on the model id.
 *
 * It is a guess, in one table, overridable in one variable — z1 has no model
 * registry and this item must not invent one. A wrong "no" costs one
 * environment variable; a wrong "yes" costs a request the server refuses.
 */
export const VISION_MODEL_PATTERNS: readonly string[] = [
  'gpt-4o*',
  'gpt-4.1*',
  'gpt-4.5*',
  'gpt-5*',
  'chatgpt-4o*',
  'o3*',
  'o4*',
  'claude-3*',
  'claude-4*',
  'claude-*sonnet*',
  'claude-*opus*',
  'claude-*haiku*',
  'gemini-2*',
  'gemini-1.5*',
  'gemini-3*',
  'deepseek-v4.1-flash',
  'deepseek-ai/deepseek-v4.1-flash',
  'deepseek-flash',
  '*vision*',
  '*-vl',
  '*-vl-*',
  'llava*',
  'pixtral*',
  'internvl*',
  'qwen2*-vl*',
  'qwen3*-vl*',
]

/** The environment variable that overrides {@link VISION_MODEL_PATTERNS}. */
export const VISION_MODELS_ENV = 'Z1_VISION_MODELS'

/**
 * min(1600, ceil(w*h/750)): an area rule with a ceiling.
 *
 * 750 is the divisor both mainstream accounting schemes land near for a
 * mid-size image, and 1600 is the most one image is charged anywhere; the exact
 * number is in `usage.inputTokens`. The floor of 1 keeps a 1×1 pixel from
 * costing nothing, which would make a transcript of images look free.
 */
export function estimateImageTokens(width: number, height: number): number {
  return Math.min(1600, Math.max(1, Math.ceil((width * height) / 750)))
}

/** Bytes at 1024-based units: `812 B`, `312 KB`, `1.2 MB`. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${String(Math.round(bytes))} B`
  const kb = bytes / 1024
  if (kb < 10) return `${trimZero(kb.toFixed(1))} KB`
  if (kb < 1024) return `${String(Math.round(kb))} KB`
  return `${trimZero((kb / 1024).toFixed(1))} MB`
}

/** `1.0 MB` reads like a rounding bug; the decimal is only there when it says something. */
function trimZero(value: string): string {
  return value.endsWith('.0') ? value.slice(0, -2) : value
}

/** MiB with one decimal, for the cap sentences a person reads. */
function mib(bytes: number): string {
  return `${(bytes / MIB).toFixed(1)} MiB`
}

/**
 * Why declared dimensions are unacceptable, as the complement of
 * `` `${name} is ` ``, or `undefined` when they fit.
 *
 * A header is data the file's author wrote, so the numbers are checked before
 * they are believed: a side past {@link MAX_IMAGE_SIDE} or a declared area past
 * {@link MAX_IMAGE_PIXELS} is refused with the numbers it claimed and the limit
 * it broke, because "over the limit" without the numbers is not something a
 * person can act on.
 */
export function checkImageSize(width: number, height: number): string | undefined {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return `is ${String(width)}x${String(height)} pixels, which is not a size`
  }
  if (width > MAX_IMAGE_SIDE) {
    return `is ${String(width)} pixels wide, over the ${String(MAX_IMAGE_SIDE)}-pixel side limit`
  }
  if (height > MAX_IMAGE_SIDE) {
    return `is ${String(height)} pixels tall, over the ${String(MAX_IMAGE_SIDE)}-pixel side limit`
  }
  const pixels = width * height
  if (pixels > MAX_IMAGE_PIXELS) {
    return `is ${String(pixels)} pixels, over the ${String(MAX_IMAGE_PIXELS / 1_000_000)}-megapixel limit`
  }
  return undefined
}

/**
 * Which cap a set of parts breaks, as the one sentence a caller reports, or
 * `undefined` when it fits.
 *
 * The count is checked first: "five images" is the useful fact about a message
 * that is also nine megabytes. Every sentence names the number the reader was
 * told (`4 images`, `8 MiB`) rather than the raw byte count, because that is the
 * limit they can act on.
 */
export function checkImageParts(parts: readonly MessagePart[]): string | undefined {
  if (parts.length > MAX_IMAGES_PER_TURN) {
    return `${String(parts.length)} images in one message, over the ${String(MAX_IMAGES_PER_TURN)}-image limit`
  }
  let total = 0
  for (const part of parts) {
    if (part.bytes > MAX_IMAGE_BYTES) {
      return `an image of ${mib(part.bytes)}, over the ${String(MAX_IMAGE_BYTES / MIB)} MiB limit`
    }
    // The host refuses these before it stores anything, so a part that breaks
    // them came from a hand-built seed: checked here because the seed is the
    // one place every caller passes through.
    const size = checkImageSize(part.width, part.height)
    if (size !== undefined) return `an image ${size}`
    total += part.bytes
  }
  if (total > MAX_TURN_IMAGE_BYTES) {
    return `${mib(total)} of images in one message, over the ${String(MAX_TURN_IMAGE_BYTES / MIB)} MiB limit`
  }
  return undefined
}

/**
 * Whether a model may be sent images.
 *
 * {@link VISION_MODELS_ENV}, when set, wins outright: a comma-separated list of
 * `provider/model`, where a trailing `*` is a prefix match on the whole string
 * (`river/deepseek-ai/*`). An empty value counts as set and means *nothing* is
 * vision-capable — that is how a person says "stop guessing" without unsetting
 * a key. Without it the built-in table is matched against the model id alone,
 * case-insensitively, because an OpenAI-compatible server's provider id is
 * z1's own label and says nothing about the model.
 */
export function isVisionModel(
  provider: string,
  model: string,
  env: Record<string, string | undefined>,
): boolean {
  const override = env[VISION_MODELS_ENV]
  if (override !== undefined) return matchesOverride(override, `${provider}/${model}`)
  const id = model.toLowerCase()
  return VISION_MODEL_PATTERNS.some((pattern) => globMatches(pattern, id))
}

function matchesOverride(list: string, handle: string): boolean {
  const lowered = handle.toLowerCase()
  for (const entry of list.split(',')) {
    const trimmed = entry.trim().toLowerCase()
    if (trimmed.length === 0) continue
    if (trimmed.endsWith('*')) {
      if (lowered.startsWith(trimmed.slice(0, -1))) return true
      continue
    }
    if (lowered === trimmed) return true
  }
  return false
}

/** Anchored glob over a model id: `*` matches any run, everything else is literal. */
function globMatches(pattern: string, value: string): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`).test(value)
}

/**
 * The refusal a caller throws when a request carries images and the model is
 * not declared vision-capable.
 *
 * One function so the provider adapter, the console's pre-check and a test
 * cannot word the same refusal three ways; it names the model, the count, the
 * variable that would fix it and the command that would.
 */
export function visionRefusal(provider: string, model: string, images: number): string {
  const handle = `${provider}/${model}`
  const noun = images === 1 ? 'image' : 'images'
  const verb = images === 1 ? 'was' : 'were'
  return (
    `the model "${handle}" is not declared vision-capable, so the ${String(images)} attached ${noun} ${verb} not sent. ` +
    `If the model does accept images, declare it with ${VISION_MODELS_ENV}=${handle}; ` +
    'otherwise switch with /model <provider/model>.'
  )
}
