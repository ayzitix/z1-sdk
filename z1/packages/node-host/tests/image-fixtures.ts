/**
 * The bytes a real image has, built here instead of committed as fixtures.
 *
 * Each builder emits a container a decoder would accept (PNG chunk CRCs, a JPEG
 * segment list, a RIFF chunk list), because the thing under test is a header
 * walk and a metadata strip: a fixture whose signature only looks right would
 * pass a wrong parser. No test decodes a pixel, so the payload is padding — the
 * sizes and the metadata blocks are what the tests need.
 */

import { crc32 } from 'node:zlib'

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const bytes = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    bytes.set(part, at)
    at += part.byteLength
  }
  return bytes
}

function text(value: string): Uint8Array {
  return new Uint8Array(Array.from(value, (character) => character.charCodeAt(0) & 0xff))
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.byteLength)
  out.set(text(type), 4)
  out.set(data, 8)
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)))
  return out
}

function pngIhdr(width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13)
  const view = new DataView(ihdr.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  ihdr.set([8, 6, 0, 0, 0], 8)
  return ihdr
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** A PNG of `width`×`height` whose image data is padding, `totalBytes` long. */
export function pngBytes(width: number, height: number, totalBytes = 4096): Uint8Array {
  const ihdr = pngChunk('IHDR', pngIhdr(width, height))
  const iend = pngChunk('IEND', new Uint8Array(0))
  const fixed = PNG_SIGNATURE.byteLength + ihdr.byteLength + iend.byteLength
  const payload = Math.max(0, totalBytes - fixed - 12)
  return concat([PNG_SIGNATURE, ihdr, pngChunk('IDAT', new Uint8Array(payload)), iend])
}

/** A PNG carrying the text and EXIF chunks a screenshot or a camera writes. */
export function pngWithMetadata(width: number, height: number, totalBytes = 4096): Uint8Array {
  const ihdr = pngChunk('IHDR', pngIhdr(width, height))
  const iend = pngChunk('IEND', new Uint8Array(0))
  const fixed = PNG_SIGNATURE.byteLength + ihdr.byteLength + iend.byteLength
  const payload = Math.max(0, totalBytes - fixed - 12 * 3)
  return concat([
    PNG_SIGNATURE,
    ihdr,
    pngChunk('tEXt', text('Comment\0shot of the office whiteboard')),
    pngChunk('eXIf', concat([text('MM\0*'), text('GPSLatitude=51.5N;SerialNumber=0421')])),
    pngChunk('IDAT', new Uint8Array(payload)),
    iend,
  ])
}

/** One JPEG segment: `FF marker length payload`. */
function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.byteLength)
  const view = new DataView(out.buffer)
  out[0] = 0xff
  out[1] = marker
  view.setUint16(2, payload.byteLength + 2)
  out.set(payload, 4)
  return out
}

function jpegApp0(): Uint8Array {
  return jpegSegment(0xe0, concat([text('JFIF\0'), new Uint8Array([1, 1, 0, 0, 1, 0, 1, 0, 0])]))
}

function jpegSof0(width: number, height: number): Uint8Array {
  const payload = new Uint8Array(15)
  const view = new DataView(payload.buffer)
  payload[0] = 8
  view.setUint16(1, height)
  view.setUint16(3, width)
  payload[5] = 3
  return jpegSegment(0xc0, payload)
}

function jpegSos(scanBytes: number): Uint8Array {
  const header = jpegSegment(0xda, new Uint8Array([3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 0x3f, 0]))
  return concat([header, new Uint8Array(scanBytes).fill(0x22)])
}

/** A JPEG with an APP0 segment in front of its frame, like every camera writes. */
export function jpegBytes(width: number, height: number, scanBytes = 16): Uint8Array {
  return concat([
    new Uint8Array([0xff, 0xd8]),
    jpegApp0(),
    jpegSof0(width, height),
    jpegSos(scanBytes),
    new Uint8Array([0xff, 0xd9]),
  ])
}

/**
 * The same JPEG plus the metadata a phone writes: EXIF (with a position), an
 * IPTC block and a comment. `variant` changes only the metadata, so two builds
 * with the same variant have identical pixels and identical stripped bytes.
 */
export function jpegWithMetadata(
  width: number,
  height: number,
  variant = 'A',
  scanBytes = 64,
): Uint8Array {
  const exif = jpegSegment(
    0xe1,
    concat([text('Exif\0\0'), text(`GPSLatitude=51.5N;GPSLongitude=0.1W;Body=SecretCam${variant}`)]),
  )
  const iptc = jpegSegment(0xed, concat([text('Photoshop 3.0\0'), text('IPTC:City=London')]))
  const comment = jpegSegment(0xfe, text(`shot from the office ${variant}`))
  return concat([
    new Uint8Array([0xff, 0xd8]),
    jpegApp0(),
    exif,
    iptc,
    comment,
    jpegSof0(width, height),
    jpegSos(scanBytes),
    new Uint8Array([0xff, 0xd9]),
  ])
}

/** A GIF89a header carrying its logical screen size. */
export function gifBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(13)
  bytes.set(text('GIF89a'), 0)
  const view = new DataView(bytes.buffer)
  view.setUint16(6, width, true)
  view.setUint16(8, height, true)
  return bytes
}

function webpChunk(fourcc: string, payload: Uint8Array): Uint8Array {
  const padded = payload.byteLength + (payload.byteLength % 2)
  const out = new Uint8Array(8 + padded)
  out.set(text(fourcc), 0)
  new DataView(out.buffer).setUint32(4, payload.byteLength, true)
  out.set(payload, 8)
  return out
}

function riff(parts: readonly Uint8Array[]): Uint8Array {
  const body = concat(parts)
  const bytes = new Uint8Array(12 + body.byteLength)
  bytes.set(text('RIFF'), 0)
  new DataView(bytes.buffer).setUint32(4, 4 + body.byteLength, true)
  bytes.set(text('WEBP'), 8)
  bytes.set(body, 12)
  return bytes
}

function webpVp8x(width: number, height: number, flags: number): Uint8Array {
  const payload = new Uint8Array(10)
  payload[0] = flags
  const w = width - 1
  const h = height - 1
  payload.set([w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff], 4)
  payload.set([h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff], 7)
  return webpChunk('VP8X', payload)
}

/** A WebP in its extended (`VP8X`) container, which stores a 24-bit canvas. */
export function webpBytes(width: number, height: number): Uint8Array {
  return riff([webpVp8x(width, height, 0), webpChunk('VP8L', new Uint8Array([0x2f, 0, 0, 0, 0]))])
}

/** A WebP that declares EXIF and XMP, and carries both. */
export function webpWithMetadata(width: number, height: number): Uint8Array {
  return riff([
    webpVp8x(width, height, 0x08 | 0x04),
    webpChunk('VP8L', new Uint8Array([0x2f, 0, 0, 0, 0])),
    webpChunk('EXIF', text('MM\0*GPSLatitude=51.5N')),
    webpChunk('XMP ', text('<x:xmpmeta>SecretCam</x:xmpmeta>')),
  ])
}
