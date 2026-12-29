import sharp from 'sharp';
import { OriginalTooLargeError } from '../cache/content-store';
import { contentStore } from '../server';
import { inLineIfLarge } from '../services/document-line';
import { EXTRACTION_LIMIT_BYTES } from '../services/extraction-limits';
import { renderImageInChild } from '../services/image-renderer';
import { IMAGE_PRESETS } from '../types';
import type { ImageOptimizeJobData, ImageProcessResult } from '../types';

/** Sanitize a value for safe logging - strips control characters and newlines */
function sanitizeLogValue(value: string): string {
  return String(value).replace(/[\x00-\x1f\x7f-\x9f\n\r]/g, '').slice(0, 200);
}

/** Throws OriginalTooLargeError for an image previews can't be made of. One that has them already is fine. */
export async function requireReadableImage(contentHash: string): Promise<void> {
  const size = (await contentStore.headOriginalSize(contentHash)) ?? 0;
  if (size <= EXTRACTION_LIMIT_BYTES.image || (await contentStore.cacheExists(contentHash, 'ai-chat'))) return;
  throw new OriginalTooLargeError(size, EXTRACTION_LIMIT_BYTES.image);
}

export async function processImage(data: ImageOptimizeJobData): Promise<ImageProcessResult> {
  const { contentHash, preset: presetName } = data;
  
  // Check if already cached
  const exists = await contentStore.cacheExists(contentHash, presetName);
  if (exists) {
    console.log('Cache hit for %s/%s', sanitizeLogValue(contentHash), sanitizeLogValue(presetName));
    return {
      success: true,
      cached: true,
      url: await contentStore.getCacheUrl(contentHash, presetName)
    };
  }

  if (!Object.hasOwn(IMAGE_PRESETS, presetName)) {
    throw new Error(`Unknown preset: ${presetName}`);
  }

  console.log('Processing image %s with preset %s', sanitizeLogValue(contentHash), sanitizeLogValue(presetName));

  try {
    const { variant, originalSize } = await inLineIfLarge((await contentStore.headOriginalSize(contentHash)) ?? 0, async () => {
      const original = await contentStore.getOriginal(contentHash, EXTRACTION_LIMIT_BYTES.image);
      if (!original) throw new Error(`Original file not found: ${contentHash}`);
      const { [presetName]: rendered } = await renderImageInChild(original, [presetName]);
      return { variant: rendered, originalSize: original.length };
    });
    const processedBuffer = variant.buffer;

    // Save to cache
    await contentStore.saveCache(contentHash, presetName, processedBuffer, variant.mimeType);

    const url = await contentStore.getCacheUrl(contentHash, presetName);

    console.log('Successfully processed %s/%s, size: %d bytes', sanitizeLogValue(contentHash), sanitizeLogValue(presetName), processedBuffer.length);

    return {
      success: true,
      cached: false,
      url,
      size: processedBuffer.length,
      originalSize,
      compressionRatio: (processedBuffer.length / originalSize * 100).toFixed(1) + '%'
    };

  } catch (error) {
    console.error('Failed to process image %s/%s:', sanitizeLogValue(contentHash), sanitizeLogValue(presetName), error);
    throw error;
  }
}

// Batch optimize function for multiple presets
export async function optimizeImageForAllPresets(contentHash: string): Promise<Record<string, ImageProcessResult>> {
  const results: Record<string, ImageProcessResult> = {};
  
  // Process all standard presets in parallel
  const presets = ['ai-chat', 'ai-vision', 'thumbnail', 'preview'];
  
  await Promise.all(
    presets.map(async (preset) => {
      try {
        results[preset] = await processImage({ contentHash, preset });
      } catch (error) {
        results[preset] = {
          success: false,
          cached: false,
          error: error instanceof Error ? error.message : 'Unknown error'
        };
      }
    })
  );

  return results;
}

// Special function for AI vision processing
export async function prepareImageForAI(
  contentHash: string,
  maxSize: number = 20 * 1024 * 1024 // 20MB max for AI providers
): Promise<{ url?: string; base64?: string; size: number }> {
  // Try to use cached AI-optimized version first
  const cached = await contentStore.getCache(contentHash, 'ai-chat');
  
  if (cached && cached.length <= maxSize) {
    return {
      url: await contentStore.getCacheUrl(contentHash, 'ai-chat'),
      size: cached.length
    };
  }

  // If not cached or too large, process it
  const original = await contentStore.getOriginal(contentHash, EXTRACTION_LIMIT_BYTES.image);
  if (!original) {
    throw new Error(`Original file not found: ${contentHash}`);
  }

  // If original is small enough and is already JPEG, use it directly
  const metadata = await sharp(original).metadata();
  if (original.length <= maxSize && metadata.format === 'jpeg') {
    return {
      url: await contentStore.getCacheUrl(contentHash, 'original'),
      size: original.length
    };
  }

  // Otherwise, optimize it
  await processImage({ contentHash, preset: 'ai-chat' });
  const optimized = await contentStore.getCache(contentHash, 'ai-chat');
  
  if (!optimized) {
    throw new Error('Failed to optimize image');
  }

  return {
    url: await contentStore.getCacheUrl(contentHash, 'ai-chat'),
    size: optimized.length
  };
}