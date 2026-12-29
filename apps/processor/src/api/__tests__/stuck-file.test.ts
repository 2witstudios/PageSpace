/**
 * One file must not hold up the next (#3561, #3566). The real one-at-a-time
 * line and the real child process, with a program stuck in a loop and a short
 * limit.
 */
import path from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FileChildRun } from '../../services/file-child';

const statuses = vi.hoisted(() => new Map<string, unknown[]>());
const detected = vi.hoisted(() => ({ mimeType: '' }));

vi.mock('../../server', () => ({
  contentStore: {
    getOriginal: async (hash: string) => Buffer.from(hash),
    inspectOriginal: async (hash: string) => ({ contentHash: hash, size: hash.length, sample: Buffer.from(hash), encrypted: false }),
    saveCache: vi.fn().mockResolvedValue({}),
  },
}));
vi.mock('../../db', () => ({
  setPageProcessing: async (id: string) => void statuses.set(id, ['processing']),
  setPageCompleted: async (id: string, text: string) => void statuses.set(id, ['completed', text]),
  setPageVisualWithContent: async (id: string, text: string) => void statuses.set(id, ['visual', text]),
  setPageFailed: async (id: string, message: string) => void statuses.set(id, ['failed', message]),
}));
vi.mock('../../services/takedown-guard', () => ({ deleteOriginalUnlessHeld: vi.fn() }));
vi.mock('../../services/processing-pipeline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/processing-pipeline')>()),
  isAllowedContentType: () => true,
  detectContentType: async () => ({ label: 'x', mimeType: detected.mimeType, score: 1, source: 'magika' }),
}));
vi.mock('../../services/file-child', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/file-child')>();
  const childPath = path.join(__dirname, '../../services/__tests__/fixtures/broken-file-child.mjs');
  const broken = { timeLimitMs: 2000, childPath };
  return {
    ...actual,
    runFileChild: <Value>(run: FileChildRun<Value>) => actual.runFileChild({ ...run, ...broken }),
    valueFromFileChild: <Value>(run: Omit<FileChildRun<Value>, 'onValue'>) => actual.valueFromFileChild<Value>({ ...run, ...broken }),
  };
});

import { runPullPipeline } from '../s3-pull-adapter';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

beforeEach(() => statuses.clear());

describe('a file that never returns', () => {
  it.each([
    ['PDF', 'application/pdf', /^This PDF took longer than .* to read/],
    ['Word document', DOCX, /^This Word document took longer than .* to read/],
    ['image', 'image/png', /^This image took longer than .* to process/],
  ])('%s: ends failed with a readable reason', async (_name, mimeType, reason) => {
    detected.mimeType = mimeType;

    await runPullPipeline({ pageId: 'stuck', contentHash: 'never returns' });

    expect(statuses.get('stuck')).toEqual(['failed', expect.stringMatching(reason)]);
  }, 30_000);

  it('lets the PDF behind it be processed', async () => {
    detected.mimeType = DOCX;
    const stuck = runPullPipeline({ pageId: 'stuck', contentHash: 'never returns' });
    await vi.waitFor(() => expect(statuses.get('stuck')).toEqual(['processing']));
    await new Promise((resolve) => setTimeout(resolve, 100));
    detected.mimeType = 'application/pdf';
    const next = runPullPipeline({ pageId: 'next', contentHash: 'shows its environment' });

    await Promise.all([stuck, next]);

    expect(statuses.get('stuck')?.[0]).toBe('failed');
    expect(statuses.get('next')).toEqual(['completed', expect.any(String)]);
  }, 30_000);
});
