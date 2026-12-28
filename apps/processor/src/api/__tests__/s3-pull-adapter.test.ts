import { describe, it, expect, vi, beforeEach } from 'vitest';

// Content safety: the rejected-upload delete skips a hash held for a takedown. Nothing is blocked here.
vi.mock('@pagespace/lib/content-safety/blocklist', () => ({ isHashBlocked: vi.fn().mockResolvedValue(false) }));

const mocks = vi.hoisted(() => ({
  getOriginal: vi.fn(),
  deleteOriginal: vi.fn().mockResolvedValue(true),
  saveCache: vi.fn().mockResolvedValue({}),
  setPageProcessing: vi.fn().mockResolvedValue(undefined),
  setPageCompleted: vi.fn().mockResolvedValue(undefined),
  setPageVisual: vi.fn().mockResolvedValue(undefined),
  setPageVisualWithContent: vi.fn().mockResolvedValue(undefined),
  setPageVisualVideo: vi.fn().mockResolvedValue(undefined),
  setPageFailed: vi.fn().mockResolvedValue(undefined),
  verifyContentHash: vi.fn(),
  detectContentType: vi.fn(),
  isAllowedContentType: vi.fn(),
  extractTextContent: vi.fn(),
  readPdfInChild: vi.fn(),
  generateImageVariants: vi.fn(),
  extractVideoMetadata: vi.fn(),
  extractVideoThumbnail: vi.fn(),
}));

vi.mock('../../server', () => ({
  contentStore: {
    getOriginal: mocks.getOriginal,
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
}));

vi.mock('../../services/pdf-reader', () => ({ readPdfInChild: mocks.readPdfInChild }));

vi.mock('../../services/processing-pipeline', () => ({
  verifyContentHash: mocks.verifyContentHash,
  detectContentType: mocks.detectContentType,
  isAllowedContentType: mocks.isAllowedContentType,
  extractTextContent: mocks.extractTextContent,
  generateImageVariants: mocks.generateImageVariants,
  extractVideoMetadata: mocks.extractVideoMetadata,
  extractVideoThumbnail: mocks.extractVideoThumbnail,
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { processor: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));

import { fetchObjectFromS3, runPullPipeline, processPdfPage } from '../s3-pull-adapter';

const HASH = 'c'.repeat(64);
const BYTES = Buffer.from('stored-bytes');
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
  mocks.verifyContentHash.mockReturnValue(true);
  mocks.isAllowedContentType.mockReturnValue(true);
  mocks.detectContentType.mockResolvedValue({ label: 'pdf', mimeType: 'application/pdf', score: 0.9, source: 'magika' });
  mocks.extractTextContent.mockResolvedValue('extracted text');
  givePdf({ text: 'extracted text', pageCount: 1, scan: false });
  mocks.generateImageVariants.mockResolvedValue({
    thumbnail: { buffer: Buffer.from('t'), mimeType: 'image/webp' },
    'ai-chat': { buffer: Buffer.from('j'), mimeType: 'image/jpeg' },
  });
  mocks.extractVideoMetadata.mockResolvedValue({ duration: 10, width: 640, height: 480 });
  mocks.extractVideoThumbnail.mockResolvedValue(Buffer.from('thumb'));
});

describe('fetchObjectFromS3', () => {
  it('returns the object bytes when present on the first try', async () => {
    mocks.getOriginal.mockResolvedValue(BYTES);
    const result = await fetchObjectFromS3(HASH, NO_WAIT);
    expect(result).toEqual(BYTES);
    expect(mocks.getOriginal).toHaveBeenCalledTimes(1);
  });

  it('retries up to 3 times when the object is not yet committed', async () => {
    mocks.getOriginal
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(BYTES);
    const result = await fetchObjectFromS3(HASH, NO_WAIT);
    expect(result).toEqual(BYTES);
    expect(mocks.getOriginal).toHaveBeenCalledTimes(3);
  });

  it('throws after exhausting all retries', async () => {
    mocks.getOriginal.mockResolvedValue(null);
    await expect(fetchObjectFromS3(HASH, NO_WAIT)).rejects.toThrow();
    expect(mocks.getOriginal).toHaveBeenCalledTimes(3);
  });
});

describe('runPullPipeline — zero-trust gates', () => {
  it('deletes the object and fails the job when the stored bytes do not match the hash', async () => {
    mocks.getOriginal.mockResolvedValue(BYTES);
    mocks.verifyContentHash.mockReturnValue(false);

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
    mocks.getOriginal.mockResolvedValue(BYTES);
    mocks.verifyContentHash.mockReturnValue(false);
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
      await Promise.all(['page-1', 'page-2', 'page-3'].map((id) => processPdfPage(id, HASH, BYTES)));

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

  it('extracts metadata + thumbnail and records video processing for a video', async () => {
    mocks.getOriginal.mockResolvedValue(BYTES);
    mocks.detectContentType.mockResolvedValue({ label: 'mp4', mimeType: 'video/mp4', score: 0.9, source: 'magika' });

    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

    expect(mocks.extractVideoMetadata).toHaveBeenCalledWith(BYTES);
    expect(mocks.extractVideoThumbnail).toHaveBeenCalledWith(BYTES);
    expect(mocks.setPageVisualVideo).toHaveBeenCalled();
  });

  it('falls back to visual for an allowed but unsupported type', async () => {
    mocks.getOriginal.mockResolvedValue(BYTES);
    mocks.detectContentType.mockResolvedValue({ label: 'bin', mimeType: 'application/octet-stream', score: 0.9, source: 'magika' });

    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);

    expect(mocks.setPageVisual).toHaveBeenCalledWith('page-1');
    expect(mocks.setPageCompleted).not.toHaveBeenCalled();
  });

  it('marks the page failed when the object can never be fetched', async () => {
    mocks.getOriginal.mockResolvedValue(null);
    await runPullPipeline({ pageId: 'page-1', contentHash: HASH }, NO_WAIT);
    expect(mocks.setPageFailed).toHaveBeenCalled();
  });
});
