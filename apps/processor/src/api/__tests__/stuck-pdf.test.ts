/**
 * One PDF must not hold up the next (#3561). The real one-at-a-time line and
 * the real child process, with a reader stuck in a loop and a short limit.
 */
import path from 'path';
import { describe, it, expect, vi } from 'vitest';
import type { PdfReaderOptions } from '../../services/pdf-reader';

const statuses = vi.hoisted(() => new Map<string, unknown[]>());

vi.mock('../../server', () => ({
  contentStore: { getOriginal: async (hash: string) => Buffer.from(hash), saveCache: vi.fn().mockResolvedValue({}) },
}));
vi.mock('../../db', () => ({
  setPageProcessing: async (id: string) => void statuses.set(id, ['processing']),
  setPageCompleted: async (id: string, text: string) => void statuses.set(id, ['completed', text]),
  setPageVisualWithContent: async (id: string, text: string) => void statuses.set(id, ['visual', text]),
  setPageFailed: async (id: string, message: string) => void statuses.set(id, ['failed', message]),
}));
vi.mock('../../services/takedown-guard', () => ({ deleteOriginalUnlessHeld: vi.fn() }));
vi.mock('../../services/processing-pipeline', () => ({
  verifyContentHash: () => true,
  isAllowedContentType: () => true,
  detectContentType: async () => ({ label: 'pdf', mimeType: 'application/pdf', score: 1, source: 'magika' }),
}));
vi.mock('../../services/pdf-reader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/pdf-reader')>();
  const childPath = path.join(__dirname, '../../services/__tests__/fixtures/broken-pdf-reader.mjs');
  return {
    ...actual,
    readPdfInChild: (bytes: Buffer, options: PdfReaderOptions) =>
      actual.readPdfInChild(bytes, { ...options, timeLimitMs: 2000, childPath }),
  };
});

import { runPullPipeline } from '../s3-pull-adapter';

describe('a PDF that never returns', () => {
  it('ends failed with a readable reason, and the PDF behind it is processed', async () => {
    const stuck = runPullPipeline({ pageId: 'stuck', contentHash: 'never returns' });
    const next = runPullPipeline({ pageId: 'next', contentHash: 'shows its environment' });

    await Promise.all([stuck, next]);

    expect(statuses.get('stuck')).toEqual(['failed', expect.stringMatching(/^This PDF took longer than .* to read/)]);
    expect(statuses.get('next')).toEqual(['completed', expect.any(String)]);
  }, 30_000);
});
