/**
 * Image sniffing and metadata removal: what may be stored, and what the bytes
 * are once they are.
 *
 * An extension is a claim the author of a file made; a signature is what the
 * decoder will do with it. A PNG named `.jpg` is a PNG, and sending it as
 * `image/jpeg` is how one mislabelled file makes a session's whole history
 * unacceptable to a provider. So the format is decided here, once, and the size
 * read from the same parse — the two numbers cannot disagree because there is
 * one parse.
 *
 * Everything in a header is data the file's author wrote, so nothing in it is
 * believed further than it is checked:
 *
 * - the declared sides and area are bounded (`@z1/node`'s caps), because z1
 *   never decodes and therefore never pays for a bomb — whatever *does* decode
 *   the picture does, and that is who the bound protects;
 * - the declared area must be reachable from the bytes actually held, so a
 *   header claiming fifty megapixels in two hundred bytes is refused rather
 *   than stored;
 * - metadata is **stripped before the bytes are stored**, so a phone photo's
 *   GPS position, camera serial and capture time never reach a provider, a
 *   journal blob or a transcript. The strips are segment and chunk surgery on
 *   the container: no pixel is re-encoded, and the result is re-parsed before
 *   it is accepted, so a strip that broke the picture cannot be stored.
 *
 * This module is also the only code in the workspace that *opens* an image
 * file. `artifacts.putFile` is the one caller; the console, the tool and the
 * provider never see bytes, only a digest.
 *
 * @module @z1/node-host/image
 */

import { lstat, open } from 'node:fs/promises'

import { checkImageSize, MAX_IMAGE_BYTES, type ImageMime } from '@z1/node'

/** Raw bytes one image may have; the same number `@z1/node` enforces. */
export { MAX_IMAGE_BYTES }

/** Bytes of the signature window every refusal names. */
const SIGNATURE_BYTES = 16

/** Enough bytes to see an `<svg>` tag behind an XML declaration, and no more. */
const MARKUP_WINDOW = 1024

/**
 * Pixels a stored byte may plausibly account for.
 *
 * A bound on the *declaration*, not a compression target: 16384 pixels per
 * stored byte is roughly a thousand times beyond what any real encoder reaches
 * (a solid-colour PNG lands near 1000), so no legitimate file is refused, while
 * a 200-byte file claiming fifty megapixels — a header that cannot describe the
 * bytes it sits in — is.
 */
export const MAX_PIXELS_PER_STORED_BYTE = 16_384

export interface ImageHeader {
  mime: ImageMime
  width: number
  height: number
}

function startsWith(bytes: Uint8Array, signature: readonly number[], at = 0): boolean {
  if (bytes.length < at + signature.length) return false
  for (const [index, value] of signature.entries()) {
    if (bytes[at + index] !== value) return false
  }
  return true
}

function ascii(bytes: Uint8Array, at: number, length: number): string {
  if (bytes.length < at + length) return ''
  let text = ''
  for (let index = 0; index < length; index += 1) text += String.fromCharCode(bytes[at + index] ?? 0)
  return text
}

function u16be(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0)
}

function u16le(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8)
}

function u32be(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at] ?? 0) * 0x1000000 +
      ((bytes[at + 1] ?? 0) << 16) +
      ((bytes[at + 2] ?? 0) << 8) +
      (bytes[at + 3] ?? 0)) >>>
    0
  )
}

function u32le(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at] ?? 0) +
      ((bytes[at + 1] ?? 0) << 8) +
      ((bytes[at + 2] ?? 0) << 16) +
      ((bytes[at + 3] ?? 0) << 24)) >>>
    0
  )
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.byteLength
  const bytes = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    bytes.set(part, at)
    at += part.byteLength
  }
  return bytes
}

/**
 * The format of one file, or `undefined` when no signature matched.
 *
 * One walk over the bytes: the mime and the two numbers come from the same
 * parse, so they cannot disagree. `undefined` means "not an image, whatever the
 * name says". A recognized signature whose header does not parse throws instead
 * — a 0×0 image would make the token estimate lie, and a caller that swallowed
 * the throw would store a part no provider can size.
 */
export function imageHeader(bytes: Uint8Array): ImageHeader | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    if (bytes.length < 24) throw new Error('not a valid PNG: its header is truncated')
    return { mime: 'image/png', width: u32be(bytes, 16), height: u32be(bytes, 20) }
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return jpegHeader(bytes)
  const gif = ascii(bytes, 0, 6)
  if (gif === 'GIF87a' || gif === 'GIF89a') {
    if (bytes.length < 10) throw new Error('not a valid GIF: its header is truncated')
    return { mime: 'image/gif', width: u16le(bytes, 6), height: u16le(bytes, 8) }
  }
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return webpHeader(bytes)
  return undefined
}

/**
 * Walk the JPEG segment list to the first start-of-frame.
 *
 * A JPEG carries its size in whichever `SOF` segment the encoder wrote, after
 * an APPn/exif block of arbitrary length, so the walk has to step over segments
 * rather than read a fixed offset. `0xFF` padding between segments is legal and
 * common.
 */
function jpegHeader(bytes: Uint8Array): ImageHeader {
  let at = 2
  while (at + 3 < bytes.length) {
    if (bytes[at] !== 0xff) throw new Error('not a valid JPEG: a segment does not start with 0xFF')
    let marker = bytes[at + 1] ?? 0
    while (marker === 0xff) {
      at += 1
      marker = bytes[at + 1] ?? 0
    }
    // Standalone markers carry no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      at += 2
      continue
    }
    const length = u16be(bytes, at + 2)
    if (length < 2) throw new Error('not a valid JPEG: a segment has no length')
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrame) {
      if (at + 9 > bytes.length) throw new Error('not a valid JPEG: its frame header is truncated')
      const height = u16be(bytes, at + 5)
      const width = u16be(bytes, at + 7)
      if (width === 0 || height === 0) throw new Error('not a valid JPEG: its frame is 0 by 0')
      return { mime: 'image/jpeg', width, height }
    }
    at += 2 + length
  }
  throw new Error('not a valid JPEG: no frame header before the end of the bytes')
}

/**
 * WebP's three container layouts: `VP8X` (extended, 24-bit canvas), `VP8 `
 * (lossy, 14-bit frame) and `VP8L` (lossless, 14-bit packed).
 */
function webpHeader(bytes: Uint8Array): ImageHeader {
  if (bytes.length < 20) throw new Error('not a valid WebP: its header is truncated')
  const chunk = ascii(bytes, 12, 4)
  if (chunk === 'VP8X') {
    if (bytes.length < 30) throw new Error('not a valid WebP: its VP8X header is truncated')
    const width = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16))
    const height = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16))
    return { mime: 'image/webp', width, height }
  }
  if (chunk === 'VP8 ') {
    if (bytes.length < 30) throw new Error('not a valid WebP: its VP8 header is truncated')
    // 3-byte frame tag, then the 9d 01 2a start code, then the dimensions.
    if ((bytes[23] ?? 0) !== 0x9d || (bytes[24] ?? 0) !== 0x01 || (bytes[25] ?? 0) !== 0x2a) {
      throw new Error('not a valid WebP: its VP8 start code is missing')
    }
    const width = u16le(bytes, 26) & 0x3fff
    const height = u16le(bytes, 28) & 0x3fff
    return { mime: 'image/webp', width, height }
  }
  if (chunk === 'VP8L') {
    if (bytes.length < 25) throw new Error('not a valid WebP: its VP8L header is truncated')
    if ((bytes[20] ?? 0) !== 0x2f) throw new Error('not a valid WebP: its VP8L signature is missing')
    const packed = u32le(bytes, 21)
    return {
      mime: 'image/webp',
      width: 1 + (packed & 0x3fff),
      height: 1 + ((packed >>> 14) & 0x3fff),
    }
  }
  throw new Error(`not a valid WebP: unknown chunk "${chunk}"`)
}

/** Formats recognised only far enough to say what they are, so a refusal can name them. */
export type RefusedFormat = 'SVG' | 'PDF' | 'BMP' | 'TIFF' | 'HEIC' | 'AVIF'

/**
 * A recognised image-ish format this build refuses, or `undefined`.
 *
 * SVG is a document a rasterizer would have to execute (scripts, external
 * references), and the rest need a decoder z1 does not ship. Naming the format
 * is the whole point: "convert it to JPEG first" is actionable, "not an image"
 * is not.
 */
export function refusedFormat(bytes: Uint8Array): RefusedFormat | undefined {
  const markup = ascii(bytes, 0, Math.min(bytes.length, MARKUP_WINDOW)).toLowerCase()
  if (markup.includes('<svg')) return 'SVG'
  if (ascii(bytes, 0, 5) === '%PDF-') return 'PDF'
  if (ascii(bytes, 0, 2) === 'BM') return 'BMP'
  if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) {
    return 'TIFF'
  }
  // ISO base media: a `ftyp` box at 4 names the brand that decides the format.
  if (ascii(bytes, 4, 4) === 'ftyp') {
    const brand = ascii(bytes, 8, 4).toLowerCase()
    if (brand === 'avif' || brand === 'avis') return 'AVIF'
    if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'mif1') return 'HEIC'
  }
  return undefined
}

/**
 * Why these bytes are not an acceptable image, as the complement of
 * `` `${name} is ` ``.
 *
 * The caller owns the name and prefixes it, so one sentence shape serves every
 * file: `shot.png is not an image: no PNG, JPEG, GIF or WebP signature in its
 * first 16 bytes`, `logo.svg is an SVG, not a raster image; convert it to PNG
 * first`. Throws the same way {@link imageHeader} does for a truncated header.
 */
export function describeImageRejection(bytes: Uint8Array): string {
  const format = refusedFormat(bytes)
  if (format === 'SVG') return 'is an SVG, not a raster image; convert it to PNG first'
  if (format === 'PDF') return 'is a PDF, not a raster image; convert it to PNG first'
  if (format === 'HEIC' || format === 'AVIF') {
    return `is a ${format} image, which z1 does not send; convert it to JPEG first`
  }
  if (format !== undefined) return `is a ${format} image, which z1 does not send; convert it to PNG first`
  return `is not an image: no PNG, JPEG, GIF or WebP signature in its first ${String(SIGNATURE_BYTES)} bytes`
}

/**
 * Remove the metadata that describes the device, the place and the moment,
 * leaving the pixels' own container untouched.
 *
 * PNG: the text and EXIF chunks, which is where a screenshot tool writes a
 * window title and a camera writes a position. The `iCCP` colour profile stays,
 * because it says how to read the pixels.
 *
 * JPEG: every application segment except APP0 (JFIF), APP2 (ICC) and APP14
 * (Adobe), plus every comment. Those three describe decoding, the rest describe
 * capture: APP1 is EXIF (GPS, serial, timestamps) and XMP, APP13 is Photoshop's
 * IPTC. No pixel is re-encoded — the segments are self-describing, so removing
 * one leaves a valid JPEG stream.
 *
 * WebP: the `EXIF` and `XMP ` chunks, with the `VP8X` flag bits cleared and the
 * RIFF size rewritten, because both are part of the file's own contract.
 *
 * GIF: unchanged, and deliberately. Its only text block is a comment; the
 * format has no standard field for a device, a position or a time, so there is
 * nothing to strip and inventing a pass would risk breaking a valid animation.
 */
export function stripMetadata(bytes: Uint8Array, mime: ImageMime): Uint8Array {
  switch (mime) {
    case 'image/png':
      return stripPng(bytes)
    case 'image/jpeg':
      return stripJpeg(bytes)
    case 'image/webp':
      return stripWebp(bytes)
    default:
      return bytes
  }
}

/** PNG chunks that carry text, EXIF or a timestamp rather than pixels. */
const PNG_METADATA_CHUNKS: ReadonlySet<string> = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME'])

function stripPng(bytes: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [bytes.subarray(0, 8)]
  let at = 8
  while (at + 8 <= bytes.length) {
    const length = u32be(bytes, at)
    const type = ascii(bytes, at + 4, 4)
    const end = at + 12 + length
    if (end > bytes.length) throw new Error('is not a valid PNG: a chunk extends past the end')
    if (!PNG_METADATA_CHUNKS.has(type)) out.push(bytes.subarray(at, end))
    at = end
  }
  if (at !== bytes.length) throw new Error('is not a valid PNG: trailing bytes after the last chunk')
  return concat(out)
}

/** JPEG application segments kept because they say how to decode the pixels. */
const JPEG_KEPT_APP = new Set([0xe0, 0xe2, 0xee])

function stripJpeg(bytes: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [bytes.subarray(0, 2)]
  let at = 2
  while (at + 1 < bytes.length) {
    if (bytes[at] !== 0xff) throw new Error('is not a valid JPEG: a segment does not start with 0xFF')
    const markerAt = at
    let marker = bytes[at + 1] ?? 0
    while (marker === 0xff) {
      at += 1
      marker = bytes[at + 1] ?? 0
    }
    if (at > markerAt) out.push(bytes.subarray(markerAt, at))
    if (marker === 0xd9) {
      out.push(bytes.subarray(at, at + 2))
      return concat(out)
    }
    // The scan begins here; entropy-coded data is not a segment list, so the
    // rest of the file is copied verbatim.
    if (marker === 0xda) {
      out.push(bytes.subarray(at))
      return concat(out)
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      out.push(bytes.subarray(at, at + 2))
      at += 2
      continue
    }
    const length = u16be(bytes, at + 2)
    if (length < 2) throw new Error('is not a valid JPEG: a segment has no length')
    const end = at + 2 + length
    if (end > bytes.length) throw new Error('is not a valid JPEG: a segment extends past the end')
    const application = marker >= 0xe0 && marker <= 0xef
    const keep = marker === 0xfe ? false : !application || JPEG_KEPT_APP.has(marker)
    if (keep) out.push(bytes.subarray(at, end))
    at = end
  }
  throw new Error('is not a valid JPEG: no end of image before the end of the bytes')
}

function stripWebp(bytes: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [bytes.subarray(0, 12)]
  let at = 12
  let first = true
  while (at + 8 <= bytes.length) {
    const fourcc = ascii(bytes, at, 4)
    const size = u32le(bytes, at + 4)
    const end = at + 8 + size + (size % 2)
    if (end > bytes.length) throw new Error('is not a valid WebP: a chunk extends past the end')
    if (fourcc === 'EXIF' || fourcc === 'XMP ') {
      at = end
      continue
    }
    if (first && fourcc === 'VP8X') {
      const chunk = new Uint8Array(bytes.subarray(at, end))
      // Bits 3 and 2 are "EXIF present" and "XMP present"; a viewer trusts the
      // flag over the chunk list, so both have to go with the chunks.
      chunk[8] = (chunk[8] ?? 0) & ~0x0c
      out.push(chunk)
    } else {
      out.push(bytes.subarray(at, end))
    }
    first = false
    at = end
  }
  if (at !== bytes.length) throw new Error('is not a valid WebP: trailing bytes after the last chunk')
  const body = concat(out)
  const riff = body.byteLength - 8
  body[4] = riff & 0xff
  body[5] = (riff >> 8) & 0xff
  body[6] = (riff >> 16) & 0xff
  body[7] = (riff >> 24) & 0xff
  return body
}

export interface StoredImage {
  /** The bytes to store: metadata removed, pixels untouched. */
  bytes: Uint8Array
  header: ImageHeader
}

/**
 * Read at most `maxBytes` of a regular file, sniff it, and prepare it to be
 * stored.
 *
 * `lstat` runs first and refuses a directory, a FIFO or a device before
 * anything is opened: opening a FIFO blocks until a writer appears, which would
 * hang the broker for a path a model can name. The size check comes before the
 * read for the same reason the read is bounded — a 12 MB PNG costs one `lstat`,
 * not 12 MB of memory. The read is bounded anyway, because a file can grow
 * between the two calls and the cap is a promise, not a guess.
 */
export async function readImageFile(path: string, maxBytes: number): Promise<StoredImage> {
  const info = await lstat(path).catch((error: unknown) => {
    throw new Error(`cannot be read: ${codeOf(error)}`)
  })
  if (info.isDirectory()) throw new Error('is a directory')
  if (!info.isFile()) throw new Error('is not a regular file')
  if (info.size > maxBytes) throw new Error(`is ${String(info.size)} bytes, over the ${String(maxBytes)}-byte limit`)

  const handle = await open(path, 'r').catch((error: unknown) => {
    throw new Error(`cannot be read: ${codeOf(error)}`)
  })
  try {
    const buffer = new Uint8Array(maxBytes + 1)
    let filled = 0
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    if (filled > maxBytes) {
      throw new Error(`is ${String(filled)} bytes, over the ${String(maxBytes)}-byte limit`)
    }
    return storeable(buffer.subarray(0, filled))
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** Prepare bytes that are already in memory, with the same refusals as a file. */
export function readImageBytes(bytes: Uint8Array, maxBytes: number): StoredImage {
  if (bytes.byteLength > maxBytes) {
    throw new Error(`is ${String(bytes.byteLength)} bytes, over the ${String(maxBytes)}-byte limit`)
  }
  return storeable(bytes)
}

/**
 * Everything between "these bytes" and "these bytes may be stored": the format,
 * the declared numbers, and the metadata that must not travel.
 */
function storeable(bytes: Uint8Array): StoredImage {
  const header = inspected(bytes)
  const stripped = stripMetadata(bytes, header.mime)
  // The strip is surgery on a container this module has just parsed, so the
  // result is parsed again: a segment walk that removed the wrong bytes would
  // otherwise store a picture no decoder can open, and every later request
  // would replay it.
  const after = parse(stripped)
  if (after === undefined || after.mime !== header.mime || after.width !== header.width || after.height !== header.height) {
    throw new Error(`is not a valid ${header.mime}: removing its metadata changed its header`)
  }
  return { bytes: stripped, header: after }
}

/** The header, with every declared number checked before it is believed. */
function inspected(bytes: Uint8Array): ImageHeader {
  const header = parse(bytes)
  if (header === undefined) throw new Error(describeImageRejection(bytes))
  const size = checkImageSize(header.width, header.height)
  if (size !== undefined) throw new Error(size)
  const pixels = header.width * header.height
  if (pixels > bytes.byteLength * MAX_PIXELS_PER_STORED_BYTE) {
    throw new Error(
      `is ${String(pixels)} pixels in ${String(bytes.byteLength)} bytes, which no image of that size can be`,
    )
  }
  return header
}

/** {@link imageHeader}, with a truncated header turned into a refusal sentence. */
function parse(bytes: Uint8Array): ImageHeader | undefined {
  try {
    return imageHeader(bytes)
  } catch (error) {
    // A truncated header is a refusal about the file, like every other one.
    throw new Error(`is ${error instanceof Error ? error.message : String(error)}`)
  }
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return error instanceof Error ? error.message : String(error)
}
