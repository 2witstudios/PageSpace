import { describe, it, expect, vi, beforeEach } from 'vitest';

// Content safety: the rejected-upload delete skips a hash held for a takedown. Nothing is blocked here.
vi.mock('@pagespace/lib/content-safety/blocklist', () => ({ isHashBlocked: vi.fn().mockResolvedValue(false) }));

const mocks = vi.hoisted(() => ({
  getOriginal: vi.fn(),
  inspectOriginal: vi.fn(),
  deleteOriginal: vi.fn().mockResolvedValue(true),
  saveCache: vi.fn().mockResolvedValue({}),
  setPageProcessing: vi.fn().mockResolvedValue(undefined),
  setPageCompleted: vi.fn().mockResolvedValue(undefined),
  setPageVisual: vi.fn().mockResolvedValue(undefined),
  setPageVisualWithContent: vi.fn().mockResolvedValue(undefined),
  setPageVisualVideo: vi.fn().mockResolvedValue(undefined),
  setPageFailed: vi.fn().mockResolvedValue(undefined),
  detectContentType: vi.fn(),
  isAllowedContentType: vi.fn(),
  extractTextContent: vi.fn(),
  readPdfInChild: vi.fn(),
  generateImageVariants: vi.fn(),
  readStoredVideo: vi.fn(),
  setPageTooLargeToExtract: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../server', () => ({
  contentStore: {
    getOriginal: mocks.getOriginal,
    inspectOriginal: mocks.inspectOriginal,
    deleteOriginal: mocks.deleteOriginal,
    saveCache: mocks.saveCache,
  },
}));

vi.mock('../../db', () => ({
  setPageProcessing: mocks.setPageProcessing,
  setPageCompleted: mocks.setPageCompleted,
  setPageVisual: mocks.setPageVisual,
  setPageVisualWithContent: mocks.setPageVisualWithContent,
  setPageVisualVideo: mocks.setPageVisualVideo,
  setPageFailed: mocks.setPageFailed,
  setPageTooLargeToExtract: mocks.setPageTooLargeToExtract,
}));

vi.mock('../../services/pdf-reader', () => ({ readPdfInChild: mocks.readPdfInChild }));

vi.mock('../../services/processing-pipeline', () => ({
  detectContentType: mocks.detectContentType,
  isAllowedContentType: mocks.isAllowedContentType,
  extractTextContent: mocks.extractTextContent,
  generateImageVariants: mocks.generateImageVariants,
}));

vi.mock('../../services/video-reader', () => ({ readStoredVideo: mocks.readStoredVideo }));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { processor: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));

import { OriginalTooLargeError } from '../../cache/content-store';
import { FileMemoryLimitError } from '../../services/file-child';
import { extractionLimitFor } from '../../services/extraction-limits';
import { fetchObjectFromS3, runPullPipeline, processPdfPage } from '../s3-pull-adapter';

const HASH = 'c'.repeat(64);
const BYTES = Buffer.from('stored-bytes');
/** What one read of the stored object finds. */
const STORED = { contentHash: HASH, size: BYTES.length, sample: BYTES, encrypted: false };
const VIDEO = { duration: 10, width: 640, height: 480, thumbnailKey: `cache/${HASH}/thumbnail.webp` };
const LIMIT = 1000;
const NO_WAIT = { delayMs: 0 };

interface ReaderOptions {
  maxPages: number;
  onPage: (page: { pageNumber: number; buffer: Buffer; mimeType: string }) => Promise<void>;
}

/** What the PDF reader finds: hands each page to onPage in order, as the real one does. */
function givePdf(pdf: { text: string; pageCount: number; scan: boolean; pages?: number[]; renderError?: string }) {
  const { pages = [], ...reading } = pdf;
  mocks.readPdfInChild.mockImplementation(async (_bytes: Buffer, { onPage }: ReaderOptions) => {
    for (const pageNumber of pages) await onPage({ pageNumber, buffer: Buffer.from(`jpeg-${pageNumber}`), mimeType: 'image/jpeg' });
    return { ...reading, renderedPages: pages };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deleteOriginal.mockResolvedValue(true);
  mocks.saveCache.mockResolvedValue({});
  mocks.inspectOriginal.mockResolvedValue(STORED);
  mocks.getOriginal.mockResolvedValue(BYTES);
  mocks.isAllowedContentType.mockReturnValue(true);
  mocks.detectContentType.mockResolvedValue({ label: 'pdf', mimeType: 'application/pdf', score: 0.9, source: 'magika' });
  mocks.extractTextContent.mockResolvedValue('extracted text');
  givePdf({ text: 'extracted text', pageCount: 1, scan: false });
  mocks.generateImageVariants.mockResolvedValue({
    thumbnail: { buffer: Buffer.from('t'), mimeType: 'image/webp' },
    'ai-chat': { buffer: Buffer.from('j'), mimeType: 'image/jpeg' },
  });
  mocks.readStoredVideo.mockResolvedValue(VIDEO);
});

describe('fetchObjectFromS3', () => {
  it('returns the object bytes when present on the first try', async () => {
    mocks.getOriginal.mockResolvedValue(BYTES);
    const result = await fetchObjectFromS3(HASH, LIMIT, NO_WAIT);
    expect(result).toEqual(BYTES);
    expect(mocks.getOriginal).toHaveBeenCalledTimes(1);
  });

  it('retries up to 3 times when the object is not yet committed', async () => {
    mocks.getOriginal
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(BYTES);
    const result = await fetchObjectFromS3(HASH, LIMIT, NO_WAIT);
    expect(result).toEqual(BYTES);
    expect(mocks.getOriginal).toHaveBeenCalledTimes(3);
  });

  it('throws after exhausting all retries', async () => {
    mocks.getOriginal.mockResolvedValue(null);
    await expect(fetchObjectFromS3(HASH, LIMIT, NO_WAIT)).rejects.toThrow();
    expect(mocks.getOriginal).toHaveBeenCalledTimes(3);
  });

  it('does not try again for a file over the limit', async () => {
    mocks.getOriginal.mockRejectedValue(new OriginalTooLargeError(2000, LIMIT));
    await expect(fetchObjectFromS3(HASH, LIMIT, NO_WAIT)).rejects.toBeInstanceOf(OriginalTooLargeError);
    expect(mocks.getOriginal).toHaveBeenCalledTimes(1);
    expect(mocks.getOriginal).toHaveBeenCalledWith(HASH, LIMIT);
  });
});

describe('runPullPipeline — a large upload that was just checked', () => {
  it('goes straight to processing, without reading the file through again', async () => {
    await runPullPipeline({ pageId: 'page-1', contentHash: HASH, verified: { size: 5e9, mimeType: 'video/mp4' } }, NO_WAIT);
    expect(mocks.inspectOriginal).not.toHaveBeenCalled();
    expect(mocks.detectContentType).not.toHaveBeenCalled();
    expect(mocks.setPageProcessing).toHaveBeenCalledWith('page-1');
    expect(mocks.setPageVisualVideo).toHaveBeenCalled();
  });
});

describe('runPullPipeline — zero-trust gates', () => {
  it('deletes the object and fails the job when the stored bytes do not match the hash', async () => {
    mocks.inspectOriginal.mockResolvedValue({ ...STORED, contentHash: 'd'.repeat(64) });

    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

    expect(mocks.deleteOriginal).toHaveBeenCalledWith(HASH);
    expect(mocks.setPageFailed).toHaveBeenCalled();
    expect(mocks.setPageCompleted).not.toHaveBeenCalled();
  });

  it('deletes the object and fails the job when the detected type is disallowed', async () => {
    mocks.getOriginal.mockResolvedValue(BYTES);
    mocks.detectContentType.mockResolvedValue({ label: 'elf', mimeType: 'application/octet-stream', score: 0.9, source: 'magika' });
    mocks.isAllowedContentType.mockReturnValue(false);

    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

    expect(mocks.deleteOriginal).toHaveBeenCalledWith(HASH);
    expect(mocks.setPageFailed).toHaveBeenCalled();
  });

  it('still marks the page failed when deleting the rejected object throws', async () => {
    mocks.inspectOriginal.mockResolvedValue({ ...STORED, contentHash: 'd'.repeat(64) });
    mocks.deleteOriginal.mockRejectedValue(new Error('S3 down'));

    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

    expect(mocks.setPageFailed).toHaveBeenCalled();
  });

  it('does not delete or persist when verification passes and type is allowed', async () => {
    mocks.getOriginal.mockResolvedValue(BYTES);
    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);
    expect(mocks.deleteOriginal).not.toHaveBeenCalled();
  });
});

describe('runPullPipeline — dispatch by detected type', () => {
  describe('PDFs', () => {
    beforeEach(() => {
      mocks.getOriginal.mockResolvedValue(BYTES);
    });

    it('marks a text PDF completed with its text', async () => {
      await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

      expect(mocks.setPageCompleted).toHaveBeenCalledWith(
        'page-1', 'extracted text', { mimeType: 'application/pdf', pageCount: 1 }, 'text',
      );
      expect(mocks.setPageVisualWithContent).not.toHaveBeenCalled();
    });

    it('lists the pages of a text PDF that were rendered', async () => {
      givePdf({ text: 'typed text', pageCount: 10, scan: false, pages: [3] });

      await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

      expect(mocks.setPageCompleted).toHaveBeenCalledWith(
        'page-1', 'typed text', { mimeType: 'application/pdf', pageCount: 10, renderedPages: [3] }, 'text',
      );
    });

    it('marks a scan visual, keeping its text and its rendered pages', async () => {
      givePdf({ text: 'p. 1', pageCount: 3, scan: true, pages: [1, 2, 3] });

      await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

      expect(mocks.setPageCompleted).not.toHaveBeenCalled();
      expect(mocks.setPageVisualWithContent).toHaveBeenCalledWith('page-1', 'p. 1', {
        mimeType: 'application/pdf', pageCount: 3, renderedPages: [1, 2, 3],
      });
      expect(mocks.saveCache.mock.calls.map((c) => [c[1], c[3]])).toEqual([
        ['pdf-page-1', 'image/jpeg'],
        ['pdf-page-2', 'image/jpeg'],
        ['pdf-page-3', 'image/jpeg'],
      ]);
    });

    it('asks for only the configured number of pages', async () => {
      const previous = process.env.PDF_RASTER_MAX_PAGES;
      process.env.PDF_RASTER_MAX_PAGES = '2';
      try {
        await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);
      } finally {
        if (previous === undefined) delete process.env.PDF_RASTER_MAX_PAGES;
        else process.env.PDF_RASTER_MAX_PAGES = previous;
      }

      expect(mocks.readPdfInChild).toHaveBeenCalledWith(BYTES, expect.objectContaining({ maxPages: 2 }));
    });

    it('still marks a scan visual when rendering stops early, recording an empty list', async () => {
      givePdf({ text: 'p. 1', pageCount: 3, scan: true, renderError: 'canvas unavailable' });

      await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

      expect(mocks.setPageFailed).not.toHaveBeenCalled();
      expect(mocks.setPageVisualWithContent).toHaveBeenCalledWith('page-1', 'p. 1', expect.objectContaining({ renderedPages: [] }));
    });

    it('reads one PDF at a time across the upload and reprocess queues', async () => {
      let open = 0;
      let peak = 0;
      mocks.readPdfInChild.mockImplementation(async () => {
        peak = Math.max(peak, ++open);
        await new Promise((resolve) => setTimeout(resolve, 5));
        open--;
        return { text: 'p. 1', pageCount: 3, scan: true, renderedPages: [] };
      });

      // pull-verify (an upload) and ingest-file (a reprocess) both land here.
      await Promise.all(['page-1', 'page-2', 'page-3'].map((id) => processPdfPage(id, HASH, async () => BYTES)));

      expect(mocks.readPdfInChild).toHaveBeenCalledTimes(3);
      expect(peak).toBe(1);
    });
  });

  it('generates image variants and marks the page visual for an image', async () => {
    mocks.getOriginal.mockResolvedValue(BYTES);
    mocks.detectContentType.mockResolvedValue({ label: 'png', mimeType: 'image/png', score: 0.9, source: 'magika' });

    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

    expect(mocks.generateImageVariants).toHaveBeenCalledWith(BYTES);
    // each variant must be cached with its own MIME type, not a hardcoded one
    expect(mocks.saveCache).toHaveBeenCalledWith(HASH, 'thumbnail', expect.anything(), 'image/webp');
    expect(mocks.saveCache).toHaveBeenCalledWith(HASH, 'ai-chat', expect.anything(), 'image/jpeg');
    expect(mocks.setPageVisual).toHaveBeenCalledWith('page-1');
  });

  it('reads a video where it is stored, never into memory', async () => {
    mocks.detectContentType.mockResolvedValue({ label: 'mp4', mimeType: 'video/mp4', score: 0.9, source: 'magika' });

    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

    expect(mocks.readStoredVideo).toHaveBeenCalledWith(HASH, false);
    expect(mocks.getOriginal).not.toHaveBeenCalled();
    expect(mocks.setPageVisualVideo).toHaveBeenCalledWith('page-1', VIDEO);
  });

  it('keeps a video usable when nothing could be read from it', async () => {
    mocks.detectContentType.mockResolvedValue({ label: 'mp4', mimeType: 'video/mp4', score: 0.9, source: 'magika' });
    mocks.readStoredVideo.mockResolvedValue({});

    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

    expect(mocks.setPageVisualVideo).toHaveBeenCalledWith('page-1', {});
    expect(mocks.setPageFailed).not.toHaveBeenCalled();
  });

  it('settles a document that takes too much memory without failing it', async () => {
    mocks.readPdfInChild.mockRejectedValue(new FileMemoryLimitError('PDF', 'read'));
    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);
    expect(mocks.setPageTooLargeToExtract).toHaveBeenCalledWith('page-1', { sizeBytes: STORED.size });
    expect(mocks.setPageFailed).not.toHaveBeenCalled();
  });

  it.each(['application/pdf', 'image/png', 'text/plain'])('settles a %s over the size limit without failing it', async (mimeType) => {
    const limit = extractionLimitFor(mimeType);
    mocks.detectContentType.mockResolvedValue({ label: 'x', mimeType, score: 0.9, source: 'magika' });
    mocks.getOriginal.mockRejectedValue(new OriginalTooLargeError(limit + 1, limit));

    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

    expect(mocks.getOriginal).toHaveBeenCalledWith(HASH, limit);
    expect(mocks.setPageTooLargeToExtract).toHaveBeenCalledWith('page-1', expect.objectContaining({ sizeBytes: limit + 1, limitBytes: limit }));
    expect(mocks.setPageFailed).not.toHaveBeenCalled();
    expect(mocks.deleteOriginal).not.toHaveBeenCalled();
  });

  it('falls back to visual for an allowed but unsupported type', async () => {
    mocks.getOriginal.mockResolvedValue(BYTES);
    mocks.detectContentType.mockResolvedValue({ label: 'bin', mimeType: 'application/octet-stream', score: 0.9, source: 'magika' });

    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

    expect(mocks.setPageVisual).toHaveBeenCalledWith('page-1');
    expect(mocks.setPageCompleted).not.toHaveBeenCalled();
  });

  it('marks the page failed when the object can never be fetched', async () => {
    mocks.inspectOriginal.mockResolvedValue(null);
    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);
    expect(mocks.setPageFailed).toHaveBeenCalled();
  });

  it('reads the object again when the download breaks off', async () => {
    mocks.inspectOriginal.mockRejectedValueOnce(new Error('aborted'));
    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);
    expect(mocks.setPageCompleted).toHaveBeenCalled();
    expect(mocks.deleteOriginal).not.toHaveBeenCalled();
  });
});
