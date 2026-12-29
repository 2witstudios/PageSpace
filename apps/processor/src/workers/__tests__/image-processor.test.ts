import { beforeEach, describe, expect, it, vi } from 'vitest';

// prepareImageForAI looks at the original's format.
const mockMetadata = vi.fn();
vi.mock('sharp', () => ({ default: () => ({ metadata: mockMetadata }) }));

const mockRender = vi.hoisted(() => vi.fn());
vi.mock('../../services/image-renderer', () => ({ renderImageInChild: mockRender }));

/** Gives `buffer` for each size asked for, a WebP thumbnail and JPEGs. */
const renders = (buffer: Buffer) => async (_bytes: Buffer, presets: string[]) =>
  Object.fromEntries(presets.map((name) => [name, { buffer, mimeType: name === 'thumbnail' ? 'image/webp' : 'image/jpeg' }]));

// Mock content store
const mockHeadOriginalSize = vi.fn(async () => 1);
const mockCacheExists = vi.fn();
const mockGetCacheUrl = vi.fn().mockResolvedValue('/cache/hash/thumbnail');
const mockGetOriginal = vi.fn();
const mockSaveCache = vi.fn().mockResolvedValue({});
const mockGetCache = vi.fn();

vi.mock('../../server', () => ({
  contentStore: {
    headOriginalSize: () => mockHeadOriginalSize(),
    cacheExists: (...args: unknown[]) => mockCacheExists(...args),
    getCacheUrl: (...args: unknown[]) => mockGetCacheUrl(...args),
    getOriginal: (...args: unknown[]) => mockGetOriginal(...args),
    saveCache: (...args: unknown[]) => mockSaveCache(...args),
    getCache: (...args: unknown[]) => mockGetCache(...args),
  },
}));

import { EXTRACTION_LIMIT_BYTES } from '../../services/extraction-limits';
import { processImage, requireReadableImage, optimizeImageForAllPresets, prepareImageForAI } from '../image-processor';

const VALID_HASH = 'a'.repeat(64);

describe('requireReadableImage', () => {
  it('refuses an image over the limit, unless its previews were made before', async () => {
    mockHeadOriginalSize.mockResolvedValueOnce(EXTRACTION_LIMIT_BYTES.image);
    await requireReadableImage(VALID_HASH);

    mockHeadOriginalSize.mockResolvedValueOnce(EXTRACTION_LIMIT_BYTES.image + 1);
    mockCacheExists.mockResolvedValueOnce(false);
    await expect(requireReadableImage(VALID_HASH)).rejects.toThrow('over the');

    mockHeadOriginalSize.mockResolvedValueOnce(EXTRACTION_LIMIT_BYTES.image + 1);
    mockCacheExists.mockResolvedValueOnce(true);
    await requireReadableImage(VALID_HASH);
  });
});

describe('processImage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCacheExists.mockResolvedValue(false);
    mockGetOriginal.mockResolvedValue(Buffer.from('original-image'));
    mockMetadata.mockResolvedValue({ width: 1920, height: 1080, format: 'jpeg' });
    mockRender.mockImplementation(renders(Buffer.from('processed')));
    mockGetCacheUrl.mockResolvedValue(`/cache/${VALID_HASH}/ai-chat`);
  });

  it('returns cached result when cache exists', async () => {
    mockCacheExists.mockResolvedValue(true);
    mockGetCacheUrl.mockResolvedValue('/cache/hash/ai-chat');

    const result = await processImage({ contentHash: VALID_HASH, preset: 'ai-chat' });

    expect(result.success).toBe(true);
    expect(result.cached).toBe(true);
    expect(result.url).toBe('/cache/hash/ai-chat');
  });

  it('processes image with ai-chat preset (jpeg)', async () => {
    const result = await processImage({ contentHash: VALID_HASH, preset: 'ai-chat' });

    expect(result.success).toBe(true);
    expect(result.cached).toBe(false);
    expect(result.size).toBeDefined();
    expect(mockRender).toHaveBeenCalledWith(Buffer.from('original-image'), ['ai-chat']);
    expect(mockSaveCache).toHaveBeenCalledWith(
      VALID_HASH,
      'ai-chat',
      Buffer.from('processed'),
      'image/jpeg'
    );
  });

  it('processes image with thumbnail preset (webp)', async () => {
    const result = await processImage({ contentHash: VALID_HASH, preset: 'thumbnail' });

    expect(result.success).toBe(true);
    expect(mockSaveCache).toHaveBeenCalledWith(
      VALID_HASH,
      'thumbnail',
      Buffer.from('processed'),
      'image/webp'
    );
  });

  it('throws when preset not found', async () => {
    await expect(
      processImage({ contentHash: VALID_HASH, preset: 'unknown-preset' })
    ).rejects.toThrow('Unknown preset: unknown-preset');
  });

  it('throws when original file not found', async () => {
    mockGetOriginal.mockResolvedValue(null);

    await expect(
      processImage({ contentHash: VALID_HASH, preset: 'ai-chat' })
    ).rejects.toThrow(`Original file not found: ${VALID_HASH}`);
  });

  it('throws when sharp processing fails', async () => {
    mockRender.mockRejectedValueOnce(new Error('Sharp processing error'));

    await expect(
      processImage({ contentHash: VALID_HASH, preset: 'ai-chat' })
    ).rejects.toThrow('Sharp processing error');
  });

  it('includes compressionRatio in result', async () => {
    mockGetOriginal.mockResolvedValue(Buffer.from('a'.repeat(1000)));
    mockRender.mockImplementation(renders(Buffer.from('b'.repeat(500))));

    const result = await processImage({ contentHash: VALID_HASH, preset: 'ai-chat' });

    expect(result.compressionRatio).toBeDefined();
    expect(result.compressionRatio).toContain('%');
  });

});

describe('optimizeImageForAllPresets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCacheExists.mockResolvedValue(false);
    mockGetOriginal.mockResolvedValue(Buffer.from('original-image'));
    mockMetadata.mockResolvedValue({ width: 100, height: 100, format: 'jpeg' });
    mockRender.mockImplementation(renders(Buffer.from('processed')));
    mockGetCacheUrl.mockResolvedValue('/cache/hash/preset');
  });

  it('processes all standard presets', async () => {
    const results = await optimizeImageForAllPresets(VALID_HASH);

    expect(results['ai-chat']).toBeDefined();
    expect(results['ai-vision']).toBeDefined();
    expect(results['thumbnail']).toBeDefined();
    expect(results['preview']).toBeDefined();
  });

  it('records error for failed presets', async () => {
    mockGetOriginal.mockResolvedValueOnce(null); // First preset fails

    const results = await optimizeImageForAllPresets(VALID_HASH);

    // Some presets may fail
    const hasError = Object.values(results).some(r => !r.success);
    expect(hasError).toBe(true);
  });

  it('returns error for failed preset without throwing', async () => {
    mockRender.mockRejectedValue(new Error('Processing failed'));

    const results = await optimizeImageForAllPresets(VALID_HASH);

    // All should have success: false
    for (const result of Object.values(results)) {
      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    }
  });
});

describe('prepareImageForAI', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockMetadata.mockResolvedValue({ width: 100, height: 100, format: 'jpeg' });
    mockRender.mockImplementation(renders(Buffer.from('processed')));
    mockGetCacheUrl.mockResolvedValue('/cache/hash/ai-chat');
    mockGetOriginal.mockResolvedValue(Buffer.from('original-image'));
    mockCacheExists.mockResolvedValue(false);
    mockSaveCache.mockResolvedValue({});
  });

  it('returns cached AI-optimized version when available and small enough', async () => {
    const cachedBuffer = Buffer.from('cached-ai-image');
    mockGetCache.mockResolvedValue(cachedBuffer);
    mockGetCacheUrl.mockResolvedValue('/cache/hash/ai-chat');

    const result = await prepareImageForAI(VALID_HASH, 100 * 1024 * 1024);

    expect(result.url).toBe('/cache/hash/ai-chat');
    expect(result.size).toBe(cachedBuffer.length);
  });

  it('processes original when cache not available', async () => {
    mockGetCache.mockResolvedValue(null);
    mockGetOriginal.mockResolvedValue(Buffer.from('original'));
    mockMetadata.mockResolvedValue({ width: 100, height: 100, format: 'jpeg' });
    mockCacheExists.mockResolvedValue(false);

    // After processing, getCache will return the optimized version
    mockGetCache.mockResolvedValueOnce(null).mockResolvedValueOnce(Buffer.from('optimized'));
    mockGetCacheUrl.mockResolvedValue('/cache/hash/ai-chat');

    const result = await prepareImageForAI(VALID_HASH);
    expect(result.url).toBeDefined();
  });

  it('uses original directly when small enough and already jpeg', async () => {
    mockGetCache.mockResolvedValue(null);
    const smallJpeg = Buffer.from('small-jpeg');
    mockGetOriginal.mockResolvedValue(smallJpeg);
    mockMetadata.mockResolvedValue({ format: 'jpeg', width: 100, height: 100 });
    mockGetCacheUrl.mockResolvedValue('/cache/hash/original');

    const result = await prepareImageForAI(VALID_HASH, 100 * 1024 * 1024);

    expect(result.url).toBe('/cache/hash/original');
    expect(result.size).toBe(smallJpeg.length);
  });

  it('throws when original file not found', async () => {
    mockGetCache.mockResolvedValue(null);
    mockGetOriginal.mockResolvedValue(null);

    await expect(prepareImageForAI(VALID_HASH)).rejects.toThrow(
      `Original file not found: ${VALID_HASH}`
    );
  });

  it('throws when optimization fails to produce cache', async () => {
    mockGetCache.mockResolvedValue(null);
    mockGetOriginal.mockResolvedValue(Buffer.from('large-non-jpeg'));
    mockMetadata.mockResolvedValue({ format: 'png', width: 100, height: 100 });
    mockCacheExists.mockResolvedValue(false);

    // processImage succeeds but getCache returns null
    mockGetCache.mockResolvedValue(null);

    await expect(prepareImageForAI(VALID_HASH)).rejects.toThrow('Failed to optimize image');
  });

  it('handles cached image that is too large', async () => {
    const largeBuffer = Buffer.alloc(30 * 1024 * 1024); // 30MB
    mockGetCache.mockResolvedValueOnce(largeBuffer);

    // Then when original is fetched
    mockGetOriginal.mockResolvedValue(Buffer.from('original'));
    mockMetadata.mockResolvedValue({ format: 'png', width: 100, height: 100 });
    mockCacheExists.mockResolvedValue(false);
    mockGetCache.mockResolvedValueOnce(Buffer.from('optimized'));

    const result = await prepareImageForAI(VALID_HASH, 20 * 1024 * 1024);
    expect(result).toBeDefined();
  });
});
