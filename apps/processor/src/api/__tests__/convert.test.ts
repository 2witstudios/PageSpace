/**
 * Convert to document, over real HTTP and with the real line and child process.
 * Only storage, the database and the permission lookup are stand-ins.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileChildRun } from '../../services/file-child';
import { buildDocx } from '../../services/__tests__/build-docx';

const HASH = 'a'.repeat(64);
const mocks = vi.hoisted(() => ({
  getOriginal: vi.fn(),
  getPage: vi.fn(),
  assertFileAccess: vi.fn(),
  isHashBlocked: vi.fn(),
  stuck: { value: false },
}));

vi.mock('../../server', () => ({ contentStore: { getOriginal: mocks.getOriginal } }));
vi.mock('../../db', () => ({ getPageForIngestion: mocks.getPage }));
vi.mock('../../services/authorization', () => ({ assertFileAccess: mocks.assertFileAccess }));
vi.mock('@pagespace/lib/content-safety/blocklist', () => ({ isHashBlocked: mocks.isHashBlocked }));
vi.mock('../../middleware/rate-limit', () => ({
  rateLimitRead: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));
vi.mock('../../services/file-child', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/file-child')>();
  const childPath = path.join(__dirname, '../../services/__tests__/fixtures/broken-file-child.mjs');
  return {
    ...actual,
    valueFromFileChild: <Value>(run: Omit<FileChildRun<Value>, 'onValue'>) =>
      actual.valueFromFileChild<Value>(mocks.stuck.value ? { ...run, childPath } : run),
  };
});

import { documentLine } from '../../services/document-line';
import { FileTimeLimitError } from '../../services/file-child';
import { convertRouter } from '../convert';

type Binding = { type: string; id: string };
const app = (binding: Binding | null = { type: 'page', id: 'page-1' }, signedIn = true) => {
  const server = express();
  server.use((req, _res, next) => {
    if (signedIn) req.auth = { userId: 'user-1', resourceBinding: binding ?? undefined } as unknown as typeof req.auth;
    next();
  });
  return server.use('/api/convert', convertRouter);
};
const convert = (...args: Parameters<typeof app>) => request(app(...args)).post('/api/convert/word/page-1');

beforeEach(() => {
  vi.resetAllMocks();
  mocks.stuck.value = false;
  mocks.getOriginal.mockResolvedValue(buildDocx(['Hello']));
  mocks.getPage.mockResolvedValue({ id: 'page-1', contentHash: HASH, mimeType: null, originalFileName: null });
  mocks.isHashBlocked.mockResolvedValue(false);
});

describe('POST /api/convert/word/:pageId', () => {
  it('answers with the HTML, as text a browser would not run', async () => {
    const res = await convert();
    expect(res.status).toBe(200);
    expect(res.text).toBe('<p>Hello</p>');
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(mocks.assertFileAccess).toHaveBeenCalledWith(expect.anything(), HASH, 'view');
  }, 30_000);

  it('refuses a request without a token', async () => {
    expect((await convert(null, false)).status).toBe(401);
  });

  it.each([
    ['another page', { type: 'page', id: 'page-2' }],
    ['a drive', { type: 'drive', id: 'drive-1' }],
    ['the file, not the page', { type: 'file', id: HASH }],
    ['nothing', null],
  ])('refuses a token bound to %s', async (_name, binding) => {
    expect((await convert(binding)).status).toBe(403);
    expect(mocks.getPage).not.toHaveBeenCalled();
  });

  it('refuses someone who cannot open the file', async () => {
    mocks.assertFileAccess.mockRejectedValue(new Error('no'));
    expect((await convert()).status).toBe(403);
    expect(mocks.getOriginal).not.toHaveBeenCalled();
  });

  it('answers 410 for a file that was taken down, and 500 when that cannot be checked', async () => {
    mocks.isHashBlocked.mockResolvedValueOnce(true);
    expect((await convert()).status).toBe(410);
    mocks.isHashBlocked.mockRejectedValueOnce(new Error('database'));
    expect((await convert()).status).toBe(500);
    expect(mocks.getOriginal).not.toHaveBeenCalled();
  });

  it('answers 404 without a page or without its file, and 400 for a page that has no file', async () => {
    mocks.getOriginal.mockResolvedValue(null);
    expect((await convert()).status).toBe(404);
    mocks.getPage.mockResolvedValue({ id: 'page-1', contentHash: null });
    expect((await convert()).status).toBe(400);
    mocks.getPage.mockResolvedValue(null);
    expect((await convert()).status).toBe(404);
  });

  it('keeps the parser’s own words to itself when the file is not a Word document', async () => {
    mocks.getOriginal.mockResolvedValue(Buffer.from('not a document'));
    const res = await convert();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to convert document' });
  }, 30_000);

  it('answers 504 with the reason when time runs out', async () => {
    mocks.getOriginal.mockRejectedValue(new FileTimeLimitError('Word document', 'convert', 30_000));
    const res = await convert();
    expect(res.status).toBe(504);
    expect(res.body.error).toMatch(/^This Word document took longer than 30 seconds to convert/);
  });

  it('answers 503 with the reason when other documents take too long', async () => {
    let finish = () => {};
    const other = documentLine.run(() => new Promise<void>((resolve) => { finish = resolve; }));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const pending = convert().then((res) => res);
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
        expect(mocks.isHashBlocked).toHaveBeenCalled();
      });
      await vi.advanceTimersByTimeAsync(15_000);
      const res = await pending;
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/other files.*try again/i);
    } finally {
      vi.useRealTimers();
      finish();
      await other;
    }
  }, 30_000);

  it('stops working when the web server hangs up', async () => {
    mocks.stuck.value = true;
    mocks.getOriginal.mockResolvedValue(Buffer.from('never returns'));
    const server = app().listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const call = http.request({ port, method: 'POST', path: '/api/convert/word/page-1' });
      call.on('error', () => undefined);
      call.end();
      await vi.waitFor(() => expect(mocks.getOriginal).toHaveBeenCalled(), { timeout: 5000 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const started = Date.now();
      call.destroy();
      // The line is free only once the stuck document's process has been ended.
      expect(await documentLine.run(async () => 'free')).toBe('free');
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      server.close();
    }
  }, 30_000);
});
