import { describe, expect, test } from 'vitest'

import {
  IMAGE_MIMES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_SIDE,
  MAX_IMAGES_PER_TURN,
  MAX_TURN_IMAGE_BYTES,
  VISION_MODEL_PATTERNS,
  checkImageParts,
  checkImageSize,
  estimateImageTokens,
  formatSize,
  isVisionModel,
  visionRefusal,
  type ImageMime,
  type ImagePart,
} from '../src/index.ts'

function part(bytes: number, width = 800, height = 600): ImagePart {
  return {
    kind: 'image',
    mime: 'image/png',
    digest: 'a'.repeat(64),
    bytes,
    width,
    height,
  }
}

describe('the caps', () => {
  test('are the three numbers the brief fixed', () => {
    expect(MAX_IMAGE_BYTES).toBe(4 * 1024 * 1024)
    expect(MAX_IMAGES_PER_TURN).toBe(4)
    expect(MAX_TURN_IMAGE_BYTES).toBe(8 * 1024 * 1024)
    expect(IMAGE_MIMES).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
  })

  test('accept four small images and refuse the fifth by count', () => {
    const four = [part(1024), part(1024), part(1024), part(1024)]
    expect(checkImageParts(four)).toBeUndefined()
    expect(checkImageParts([...four, part(1024)])).toBe(
      '5 images in one message, over the 4-image limit',
    )
  })

  test('refuse one image over 4 MiB, naming the size it has', () => {
    expect(checkImageParts([part(MAX_IMAGE_BYTES + 1)])).toBe(
      'an image of 4.0 MiB, over the 4 MiB limit',
    )
  })

  test('refuse a total over 8 MiB that no single image breaks', () => {
    const each = 2_600_000
    expect(checkImageParts([part(each), part(each), part(each), part(each)])).toBe(
      '9.9 MiB of images in one message, over the 8 MiB limit',
    )
  })

  test('count 4 MiB of images as inside the limit, not over it', () => {
    expect(checkImageParts([part(MAX_IMAGE_BYTES)])).toBeUndefined()
  })

  test('refuse a part whose declared dimensions are a bomb', () => {
    expect(checkImageParts([part(1024, 2 ** 31 - 1, 2 ** 31 - 1)])).toBe(
      'an image is 2147483647 pixels wide, over the 16384-pixel side limit',
    )
  })
})

describe('checkImageSize', () => {
  test('admits a phone photo and a 4K screenshot', () => {
    expect(checkImageSize(4000, 3000)).toBeUndefined()
    expect(checkImageSize(3840, 2160)).toBeUndefined()
    // A 45 MP camera body, which is what the area limit is calibrated above.
    expect(checkImageSize(8192, 5464)).toBeUndefined()
  })

  test('refuses a side past the limit, naming the numbers and the limit', () => {
    expect(checkImageSize(MAX_IMAGE_SIDE + 1, 100)).toBe(
      'is 16385 pixels wide, over the 16384-pixel side limit',
    )
    expect(checkImageSize(100, MAX_IMAGE_SIDE + 1)).toBe(
      'is 16385 pixels tall, over the 16384-pixel side limit',
    )
  })

  test('refuses an area past the megapixel limit even when both sides pass', () => {
    // 12000 x 5000 is 60 MP: each side passes, the area does not.
    expect(checkImageSize(12_000, 5_000)).toBe('is 60000000 pixels, over the 50-megapixel limit')
    // The exact corner: 16384 x 16384 is 268 MP, inside the side limit and far
    // outside the area one.
    expect(checkImageSize(MAX_IMAGE_SIDE, MAX_IMAGE_SIDE)).toContain('-megapixel limit')
    expect(MAX_IMAGE_PIXELS).toBe(50_000_000)
  })

  test('refuses a size that is not a size', () => {
    expect(checkImageSize(0, 10)).toBe('is 0x10 pixels, which is not a size')
    expect(checkImageSize(10.5, 10)).toBe('is 10.5x10 pixels, which is not a size')
  })
})

describe('estimateImageTokens', () => {
  test('charges a 1440x900 screenshot the ceiling, not its raw area', () => {
    expect(estimateImageTokens(1440, 900)).toBe(1600)
  })

  test('never charges zero, and scales with a small image', () => {
    expect(estimateImageTokens(1, 1)).toBe(1)
    expect(estimateImageTokens(100, 100)).toBe(14)
  })
})

describe('formatSize', () => {
  test('is 1024-based, one decimal below 10 KiB and above 1 MiB', () => {
    expect(formatSize(812)).toBe('812 B')
    expect(formatSize(1536)).toBe('1.5 KB')
    expect(formatSize(40 * 1024)).toBe('40 KB')
    expect(formatSize(319_488)).toBe('312 KB')
    expect(formatSize(1_258_291)).toBe('1.2 MB')
    expect(formatSize(1024 * 1024)).toBe('1 MB')
  })
})

describe('isVisionModel', () => {
  const env = (value?: string): Record<string, string | undefined> =>
    value === undefined ? {} : { Z1_VISION_MODELS: value }

  test('matches the built-in table against the model id alone, case-insensitively', () => {
    expect(isVisionModel('river', 'gpt-4o-mini-2024-07-18', env())).toBe(true)
    expect(isVisionModel('anyone', 'GPT-4O', env())).toBe(true)
    expect(isVisionModel('river', 'claude-3-5-sonnet-20241022', env())).toBe(true)
    expect(isVisionModel('river', 'qwen2.5-vl-7b-instruct', env())).toBe(true)
    expect(isVisionModel('river', 'llava:13b', env())).toBe(true)
  })

  test('recognizes DeepSeek V4.1 Flash and its API alias', () => {
    expect(isVisionModel('river', 'deepseek-ai/DeepSeek-V4.1-Flash', env())).toBe(true)
    expect(isVisionModel('river', 'deepseek-v4.1-flash', env())).toBe(true)
    expect(isVisionModel('deepseek', 'deepseek-flash', env())).toBe(true)
    expect(isVisionModel('river', 'deepseek-ai/DeepSeek-V3.2', env())).toBe(false)
    expect(isVisionModel('river', 'deepseek-ai/DeepSeek-V4.1-Flash', env('river/gpt-4o'))).toBe(false)
  })

  test('a provider id the table does not know is irrelevant to the built-in match', () => {
    expect(isVisionModel('some-local-server', 'gemini-2.0-flash', env())).toBe(true)
  })

  test('Z1_VISION_MODELS wins outright, exactly and by prefix', () => {
    expect(isVisionModel('river', 'x', env('river/x'))).toBe(true)
    expect(isVisionModel('river', 'y', env('river/x'))).toBe(false)
    expect(isVisionModel('river', 'deepseek-ai/DeepSeek-V4.1-Flash', env('river/deepseek-ai/*'))).toBe(
      true,
    )
    // The override also says no to a model the built-in table says yes to.
    expect(isVisionModel('river', 'gpt-4o', env('river/something-else'))).toBe(false)
  })

  test('an empty Z1_VISION_MODELS means nothing is vision-capable', () => {
    expect(isVisionModel('river', 'gpt-4o', env(''))).toBe(false)
    expect(isVisionModel('river', 'gpt-4o', env(' , '))).toBe(false)
  })

  test('the table is a list of patterns, not one regex', () => {
    expect(VISION_MODEL_PATTERNS).toContain('*-vl')
    expect(isVisionModel('river', 'internvl2-8b', env())).toBe(true)
    expect(isVisionModel('river', 'plain-text-model', env())).toBe(false)
  })
})

describe('visionRefusal', () => {
  test('is the one sentence the provider, the console and the mock quote', () => {
    expect(visionRefusal('river', 'deepseek-ai/DeepSeek-V4.1-Flash', 1)).toBe(
      'the model "river/deepseek-ai/DeepSeek-V4.1-Flash" is not declared vision-capable, so the 1 attached image was not sent. ' +
        'If the model does accept images, declare it with Z1_VISION_MODELS=river/deepseek-ai/DeepSeek-V4.1-Flash; ' +
        'otherwise switch with /model <provider/model>.',
    )
  })

  test('counts several images in the plural', () => {
    expect(visionRefusal('river', 'x', 3)).toContain('so the 3 attached images were not sent.')
  })
})

describe('ImageMime', () => {
  test('every mime the part type allows is one the sniffer can answer', () => {
    const mimes: readonly ImageMime[] = IMAGE_MIMES
    expect(mimes).toHaveLength(4)
  })
})
