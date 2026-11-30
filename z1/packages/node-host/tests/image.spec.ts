import { createHash as sha256 } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, test } from 'vitest'

import type { ArtifactService, ToolService } from '@z1/runtime'
import {
  MAX_IMAGE_BYTES,
  imageHeader,
  readImageBytes,
  stripMetadata,
  type WorkerHostServices,
} from '../src/index.ts'
import { ModuleWorker } from '../src/index.ts'
import {
  gifBytes,
  jpegBytes,
  jpegWithMetadata,
  pngBytes,
  pngWithMetadata,
  webpBytes,
  webpWithMetadata,
} from './image-fixtures.ts'

const MODULE_DIR = fileURLToPath(new URL('./fixtures/images', import.meta.url))
const NODE_IDS = ['com.example.images.put']
const PUT = 'com.example.images.put'

const workers: ModuleWorker[] = []
const roots: string[] = []

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.dispose().catch(() => undefined)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** A store that keeps bytes by hash, like the journal's `blobs` table. */
function memoryStore(): ArtifactService & { readonly puts: number } {
  const blobs = new Map<string, Uint8Array>()
  let puts = 0
  return {
    get puts() {
      return puts
    },
    async put(data: Uint8Array): Promise<string> {
      puts += 1
      const digest = sha256('sha256').update(data).digest('hex')
      blobs.set(digest, new Uint8Array(data))
      return digest
    },
    async get(hash: string): Promise<Uint8Array> {
      const bytes = blobs.get(hash)
      if (bytes === undefined) throw new Error(`artifact not found: ${hash}`)
      return bytes
    },
  }
}

function createWorker(
  store: ArtifactService,
  granted: string,
): ModuleWorker {
  const tools: ToolService = {
    call: async (name) => {
      throw new Error(`unexpected tool call "${name}"`)
    },
    list: async () => [],
  }
  const services: WorkerHostServices = {
    llm: {
      chat: async () => ({ message: { role: 'assistant', content: '' }, toolCalls: [], stopReason: 'stop' }),
    },
    tools,
    fs: {
      read: async () => {
        throw new Error('fs.read is not used by these tests')
      },
      write: async () => {
        throw new Error('fs.write is not used by these tests')
      },
    },
    artifacts: store,
    approval: { request: async () => 'allowed-once' },
  }
  const worker = new ModuleWorker({
    moduleDir: MODULE_DIR,
    entry: 'index.js',
    manifestNodeIds: NODE_IDS,
    // `${moduleDir}/**` is the module's own tree; the second grant is a temp
    // directory so a test can write a 12 MiB file outside the repository.
    capabilities: { fs: { read: [`\${moduleDir}/**`, `${granted}/**`] } },
    services,
  })
  workers.push(worker)
  return worker
}

/** A workspace directory pair: `granted` is readable, `denied` is not. */
async function makeRoots(): Promise<{ root: string; granted: string; denied: string }> {
  const root = await mkdtemp(join(tmpdir(), 'z1-host-image-'))
  roots.push(root)
  const granted = join(root, 'granted')
  const denied = join(root, 'denied')
  await mkdir(granted, { recursive: true })
  await mkdir(denied, { recursive: true })
  return { root, granted, denied }
}

async function put(
  worker: ModuleWorker,
  inputs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const outputs = await worker.execute(PUT, {}, inputs as never, null)
  const result = outputs['result']
  if (typeof result !== 'object' || result === null) throw new Error('putFile answered no record')
  return result as Record<string, unknown>
}

describe('imageHeader', () => {
  test('answers the mime and the real dimensions of a PNG', () => {
    expect(imageHeader(pngBytes(1, 1, 64))).toEqual({ mime: 'image/png', width: 1, height: 1 })
    expect(imageHeader(pngBytes(1440, 900, 4096))).toEqual({
      mime: 'image/png',
      width: 1440,
      height: 900,
    })
  })

  test('walks a JPEG segment list instead of reading a fixed offset', () => {
    // The APP0 segment in front of the frame is what a fixed-offset parser
    // would read as the frame.
    expect(imageHeader(jpegBytes(1200, 800))).toEqual({
      mime: 'image/jpeg',
      width: 1200,
      height: 800,
    })
    expect(imageHeader(jpegWithMetadata(1024, 768))).toEqual({
      mime: 'image/jpeg',
      width: 1024,
      height: 768,
    })
  })

  test('answers GIF and both WebP layouts', () => {
    expect(imageHeader(gifBytes(640, 480))).toEqual({ mime: 'image/gif', width: 640, height: 480 })
    expect(imageHeader(webpBytes(1280, 720))).toEqual({
      mime: 'image/webp',
      width: 1280,
      height: 720,
    })
  })

  test('answers undefined for a text file, an SVG, a PDF and an empty file', () => {
    expect(imageHeader(new TextEncoder().encode('just some notes\n'))).toBeUndefined()
    expect(imageHeader(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined()
    expect(imageHeader(new TextEncoder().encode('%PDF-1.7\n'))).toBeUndefined()
    expect(imageHeader(new Uint8Array(0))).toBeUndefined()
  })

  test('throws for a header that does not parse', () => {
    expect(() => imageHeader(pngBytes(1, 1, 64).subarray(0, 16))).toThrow(
      'not a valid PNG: its header is truncated',
    )
  })
})

describe('the declared numbers are checked before they are believed', () => {
  test('a PNG claiming 2^31-1 pixels a side is refused, and nothing is stored', async () => {
    const store = memoryStore()
    const { granted } = await makeRoots()
    const worker = createWorker(store, granted)
    await worker.start()
    const bytes = pngBytes(2 ** 31 - 1, 2 ** 31 - 1, 4096)
    const path = join(granted, 'bomb.png')
    await writeFile(path, bytes)

    await expect(put(worker, { path })).rejects.toThrow(
      'is 2147483647 pixels wide, over the 16384-pixel side limit',
    )
    expect(store.puts).toBe(0)
  })

  test('a header claiming more pixels than the bytes can hold is refused', async () => {
    const store = memoryStore()
    const { granted } = await makeRoots()
    const worker = createWorker(store, granted)
    await worker.start()
    // 25 megapixels declared in ~300 bytes: inside every cap, impossible for
    // any encoder, and exactly the shape a forged header has.
    const bytes = pngBytes(5000, 5000, 300)
    const path = join(granted, 'forged.png')
    await writeFile(path, bytes)

    await expect(put(worker, { path })).rejects.toThrow(
      /is 25000000 pixels in \d+ bytes, which no image of that size can be/,
    )
    expect(store.puts).toBe(0)
  })

  test('a legitimate 12-megapixel image still passes', async () => {
    const store = memoryStore()
    const { granted } = await makeRoots()
    const worker = createWorker(store, granted)
    await worker.start()
    const bytes = pngBytes(4000, 3000, 3 * 1024 * 1024)
    const path = join(granted, 'photo.png')
    await writeFile(path, bytes)

    const result = await put(worker, { path })
    expect(result['width']).toBe(4000)
    expect(result['height']).toBe(3000)
    expect(result['mime']).toBe('image/png')
    expect(store.puts).toBe(1)
  })

  test('a 12 MiB file is refused by size before it is read, and nothing is stored', async () => {
    const store = memoryStore()
    const { granted } = await makeRoots()
    const worker = createWorker(store, granted)
    await worker.start()
    const bytes = pngBytes(4000, 3000, 12 * 1024 * 1024)
    const path = join(granted, 'huge.png')
    await writeFile(path, bytes)

    await expect(put(worker, { path })).rejects.toThrow(
      'is 12582912 bytes, over the 4194304-byte limit',
    )
    expect(store.puts).toBe(0)
  })
})

describe('metadata never leaves this process', () => {
  test('a JPEG loses its EXIF position, IPTC block and comment, and keeps its frame', () => {
    const original = jpegWithMetadata(1024, 768)
    const stripped = stripMetadata(original, 'image/jpeg')
    const text = new TextDecoder('utf8', { fatal: false }).decode(stripped)

    expect(text).not.toContain('GPSLatitude')
    expect(text).not.toContain('Exif')
    expect(text).not.toContain('IPTC')
    expect(text).not.toContain('shot from the office')
    expect(stripped.byteLength).toBeLessThan(original.byteLength)
    // The picture's own header is untouched: same format, same size.
    expect(imageHeader(stripped)).toEqual({ mime: 'image/jpeg', width: 1024, height: 768 })
    // The JFIF segment is kept: it says how to decode, not where it was taken.
    expect(new TextDecoder().decode(stripped)).toContain('JFIF')
  })

  test('two photos differing only in their metadata store as one digest', async () => {
    const store = memoryStore()
    const { granted } = await makeRoots()
    const worker = createWorker(store, granted)
    await worker.start()
    const first = join(granted, 'a.jpg')
    const second = join(granted, 'b.jpg')
    await writeFile(first, jpegWithMetadata(800, 600, 'A'))
    await writeFile(second, jpegWithMetadata(800, 600, 'B'))

    const one = await put(worker, { path: first })
    const two = await put(worker, { path: second })
    // Different source bytes (the metadata differs) address the same picture.
    expect(two['digest']).toBe(one['digest'])
    expect(two['bytes']).toBe(one['bytes'])
  })

  test('a PNG loses its text and EXIF chunks and keeps its image data', () => {
    const original = pngWithMetadata(1440, 900)
    const stripped = stripMetadata(original, 'image/png')
    const text = new TextDecoder().decode(stripped)

    expect(text).not.toContain('shot of the office')
    expect(text).not.toContain('eXIf')
    expect(text).not.toContain('tEXt')
    expect(stripped.byteLength).toBeLessThan(original.byteLength)
    expect(imageHeader(stripped)).toEqual({ mime: 'image/png', width: 1440, height: 900 })
    expect(text).toContain('IHDR')
    expect(text).toContain('IDAT')
  })

  test('a WebP loses its EXIF and XMP chunks, and its own header says so', () => {
    const original = webpWithMetadata(1280, 720)
    const stripped = stripMetadata(original, 'image/webp')
    const text = new TextDecoder().decode(stripped)

    expect(text).not.toContain('GPSLatitude')
    expect(text).not.toContain('SecretCam')
    expect(stripped.byteLength).toBeLessThan(original.byteLength)
    // The VP8X presence bits and the RIFF length are part of the contract: a
    // viewer trusts the flag over the chunk list.
    const view = new DataView(stripped.buffer, stripped.byteOffset, stripped.byteLength)
    expect(view.getUint32(4, true)).toBe(stripped.byteLength - 8)
    expect(stripped[20]).toBe(0)
    expect(imageHeader(stripped)).toEqual({ mime: 'image/webp', width: 1280, height: 720 })
  })

  test('bytes with no metadata are stored unchanged', () => {
    const gif = gifBytes(64, 64)
    expect(stripMetadata(gif, 'image/gif')).toEqual(gif)
    const png = pngBytes(64, 64, 4096)
    expect(stripMetadata(png, 'image/png')).toEqual(png)
  })

  test('a container the strip cannot walk is refused instead of stored', () => {
    // The last chunk (IEND) claims a length past the end of the file: a strip
    // that trusted it would copy rubbish and store a picture no decoder opens.
    const broken = new Uint8Array(pngWithMetadata(1440, 900))
    new DataView(broken.buffer).setUint32(broken.byteLength - 12, 0x0fffffff)
    expect(() => readImageBytes(broken, MAX_IMAGE_BYTES)).toThrow(
      /is not a valid PNG: a chunk extends past the end/,
    )
  })
})

describe('artifacts.putFile', () => {
  test('answers a digest that resolves to the same bytes, with the header numbers', async () => {
    const store = memoryStore()
    const { granted } = await makeRoots()
    const worker = createWorker(store, granted)
    await worker.start()
    const bytes = pngBytes(1000, 500, MAX_IMAGE_BYTES)
    const path = join(granted, 'shot.png')
    await writeFile(path, bytes)

    const result = await put(worker, { path })
    expect(result['mime']).toBe('image/png')
    expect(result['bytes']).toBe(MAX_IMAGE_BYTES)
    expect(result['width']).toBe(1000)
    expect(result['height']).toBe(500)
    const digest = result['digest']
    expect(typeof digest).toBe('string')
    const stored = await store.get(digest as string)
    // A deep-equality walk over four million bytes costs half a minute in the
    // assertion itself; the hash is what the store promises anyway.
    expect(stored.byteLength).toBe(bytes.byteLength)
    expect(sha256('sha256').update(stored).digest('hex')).toBe(
      sha256('sha256').update(bytes).digest('hex'),
    )
  })

  test('a path outside the fs.read grant is denied by the broker, with no read', async () => {
    const store = memoryStore()
    const { granted, denied } = await makeRoots()
    const worker = createWorker(store, granted)
    await worker.start()
    const path = join(denied, 'elsewhere.png')
    await writeFile(path, pngBytes(10, 10, 4096))

    await expect(put(worker, { path })).rejects.toThrow(
      /capability denied for artifacts\.putFile/,
    )
    expect(store.puts).toBe(0)
  })

  test('base64 bytes are stored under the declared name and mime', async () => {
    const store = memoryStore()
    const { granted } = await makeRoots()
    const worker = createWorker(store, granted)
    await worker.start()
    const bytes = Buffer.from(pngBytes(800, 600, 8192))
    const result = await put(worker, {
      data: bytes.toString('base64'),
      name: 'pasted.png',
    })
    expect(result['mime']).toBe('image/png')
    expect(result['width']).toBe(800)
    await expect(store.get(result['digest'] as string)).resolves.toEqual(new Uint8Array(bytes))
  })

  test('a declared mime the bytes contradict is refused', async () => {
    const store = memoryStore()
    const { granted } = await makeRoots()
    const worker = createWorker(store, granted)
    await worker.start()
    const path = join(granted, 'shot.png')
    await writeFile(path, pngBytes(10, 10, 4096))

    await expect(put(worker, { path, mime: 'image/jpeg' })).rejects.toThrow(
      'image/jpeg does not match the bytes, which are image/png',
    )
    expect(store.puts).toBe(0)
  })

  test('neither input alone is accepted', async () => {
    const store = memoryStore()
    const { granted } = await makeRoots()
    const worker = createWorker(store, granted)
    await worker.start()
    await expect(put(worker, {})).rejects.toThrow(/requires a non-empty "path" or "data"/)
    await expect(put(worker, { data: 'AAAA' })).rejects.toThrow(/requires "name" with "data"/)
    await expect(put(worker, { path: 'a.png', data: 'AAAA' })).rejects.toThrow(
      /either "path" or "data", not both/,
    )
    expect(store.puts).toBe(0)
  })
})
