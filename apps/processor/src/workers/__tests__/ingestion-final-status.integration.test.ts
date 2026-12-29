/**
 * Ingestion must leave a page in a final status (#3552).
 *
 * The adapter's unit tests mock db.ts, so a writer that records a result but
 * forgets `processingStatus` looks fine there: that is how every uploaded video
 * stayed 'processing' until the stuck-page reconciler failed it. Here the real
 * pipeline, the real SQL, a real pg-boss and the real reconciler run against
 * Postgres. Only object storage and the byte processors (Magika, sharp, ffmpeg)
 * are stand-ins.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import PgBoss from 'pg-boss';
import { createId } from '@paralleldrive/cuid2';
import { requireDbUrl } from '@pagespace/db/test/require-db';

const mocks = vi.hoisted(() => ({
  getOriginal: vi.fn(),
  inspectOriginal: vi.fn(),
  detectContentType: vi.fn(),
}));

vi.mock('../../server', () => ({
  contentStore: { getOriginal: mocks.getOriginal, inspectOriginal: mocks.inspectOriginal, saveCache: vi.fn().mockResolvedValue({}) },
}));

vi.mock('../../services/processing-pipeline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/processing-pipeline')>()),
  detectContentType: mocks.detectContentType,
  generateImageVariants: async () => ({}),
}));

vi.mock('../../services/video-reader', () => ({
  readStoredVideo: async () => ({ duration: 10, width: 640, height: 480 }),
}));

import { OriginalTooLargeError } from '../../cache/content-store';
import { runPullPipeline } from '../../api/s3-pull-adapter';
import { getPoolForWorker, setPageFailed, setPageTooLargeToExtract, setPageVideoProcessed, setPageVisual } from '../../db';
import { toStorableError } from '../../utils/storable-text';
import { runStuckPageReconciler } from '../stuck-page-reconciler-worker';

const url = process.env.DATABASE_URL;
requireDbUrl(url, 'DATABASE_URL', 'ingestion-final-status.integration.test.ts');
// This suite takes jobs off the pull-verify queue and reconciles every stuck
// page it finds, so it must never run against a database holding real work.
if (url && !new URL(url).pathname.includes('test')) {
  throw new Error('ingestion-final-status.integration.test.ts needs a disposable database with "test" in its name');
}

const HASH = 'c'.repeat(64);
const driveId = `drv_${createId()}`;
const userId = `usr_${createId()}`;
const NO_WAIT = { delayMs: 0 };

let boss: PgBoss;
const pageIds: string[] = [];

async function exec(text: string, values?: unknown[]) {
  const client = await getPoolForWorker().connect();
  try {
    return await client.query(text, values);
  } finally {
    client.release();
  }
}

/** A FILE page old enough for the reconciler to consider it stuck. */
async function insertFilePage(mimeType: string, status = 'pending'): Promise<string> {
  const id = `pg_${createId()}`;
  pageIds.push(id);
  await exec(
    `INSERT INTO pages (id, title, type, content, "driveId", position, "isTrashed", "filePath",
                        "mimeType", "processingStatus", "createdAt", "updatedAt")
     VALUES ($1, 'private-title', 'FILE', '', $2, 1, false, $3, $4, $5,
             NOW() - interval '2 days', NOW() - interval '2 days')`,
    [id, driveId, HASH, mimeType, status],
  );
  return id;
}

async function readPage(id: string) {
  const { rows } = await exec(
    'SELECT "processingStatus", "processingError", "extractionMetadata" FROM pages WHERE id = $1',
    [id],
  );
  return rows[0] as {
    processingStatus: string;
    processingError: string | null;
    extractionMetadata: Record<string, unknown> | null;
  };
}

interface FailedPage {
  pageId: string;
  [key: string]: unknown;
}

/** One reconciler pass, as queue-manager wires it. Returns the pages it failed. */
async function reconcile(): Promise<FailedPage[]> {
  const failedPages: FailedPage[] = [];
  await runStuckPageReconciler({
    connect: () => getPoolForWorker().connect(),
    enqueuePullVerify: async (data) => {
      const id = await boss.send('pull-verify', data, {
        singletonKey: `reconcile:${data.pageId}`,
        retryLimit: 0,
      });
      if (!id) throw new Error('duplicate or rejected');
      return id;
    },
    alert: (_message, context) => {
      if (Array.isArray(context.failedPages)) failedPages.push(...(context.failedPages as FailedPage[]));
    },
    policy: { staleThresholdMs: 15 * 60 * 1000, maxReconcileAttempts: 3, batchLimit: 500 },
  });
  return failedPages;
}

/** Take the queued pull-verify jobs and settle each the way `settle` says. */
async function settleQueued(settle: (job: PgBoss.Job<{ pageId: string }>) => Promise<void>): Promise<void> {
  for (const job of await boss.fetch<{ pageId: string }>('pull-verify', { batchSize: 100 })) {
    await settle(job);
  }
}

describe.skipIf(!url)('ingestion final status', () => {
  beforeAll(async () => {
    boss = new PgBoss({ connectionString: url, schema: 'pgboss', max: 2, supervise: false, schedule: false });
    boss.on('error', () => undefined);
    await boss.start();
    await boss.createQueue('pull-verify');
    await boss.createQueue('ingest-file');
    await exec(
      `INSERT INTO users (id, email, name, "createdAt", "updatedAt") VALUES ($1, $2, 'Ingest Test', NOW(), NOW())`,
      [userId, `ingest-${userId}@example.test`],
    );
    await exec(
      `INSERT INTO drives (id, name, slug, "ownerId", "createdAt", "updatedAt") VALUES ($1, 'Ingest Test', $2, $3, NOW(), NOW())`,
      [driveId, `ingest-${driveId}`, userId],
    );
  }, 60_000);

  afterAll(async () => {
    await exec(`DELETE FROM pgboss.job WHERE data->>'pageId' = ANY($1::text[])`, [pageIds]);
    await exec('DELETE FROM pages WHERE "driveId" = $1', [driveId]);
    await exec('DELETE FROM drives WHERE id = $1', [driveId]);
    await exec('DELETE FROM users WHERE id = $1', [userId]);
    await boss.stop({ graceful: false });
  });

  beforeEach(async () => {
    await exec('DELETE FROM pages WHERE "driveId" = $1', [driveId]);
    mocks.getOriginal.mockReset().mockResolvedValue(Buffer.from('stored bytes'));
    mocks.inspectOriginal.mockReset().mockResolvedValue({ contentHash: HASH, size: 12, sample: Buffer.from('stored bytes'), encrypted: false });
    mocks.detectContentType.mockReset();
  });

  describe('runPullPipeline (real Postgres)', () => {
    it.each([
      ['image/png', 'visual'],
      ['video/mp4', 'visual'],
      ['text/plain', 'completed'],
      ['application/octet-stream', 'visual'],
    ])('given %s bytes, leaves the page %s', async (mimeType, expected) => {
      mocks.detectContentType.mockResolvedValue({ label: 'x', mimeType, score: 1, source: 'magika' });
      const pageId = await insertFilePage(mimeType);

      await runPullPipeline({ pageId, contentHash: HASH }, NO_WAIT);

      expect((await readPage(pageId)).processingStatus).toBe(expected);
    });

    it('given a file too large to read, leaves the page usable and says why it has no text', async () => {
      mocks.detectContentType.mockResolvedValue({ label: 'txt', mimeType: 'text/plain', score: 1, source: 'magika' });
      mocks.getOriginal.mockRejectedValue(new OriginalTooLargeError(3_000_000_000, 50));
      const pageId = await insertFilePage('text/plain');

      await runPullPipeline({ pageId, contentHash: HASH }, NO_WAIT);

      expect(await readPage(pageId)).toEqual({
        processingStatus: 'visual',
        processingError: null,
        extractionMetadata: { skippedReason: 'too_large', sizeBytes: 3_000_000_000, limitBytes: 50 },
      });
    });

    it('given a video, keeps its metadata and is never picked up by the reconciler', async () => {
      mocks.detectContentType.mockResolvedValue({ label: 'mp4', mimeType: 'video/mp4', score: 1, source: 'magika' });
      const pageId = await insertFilePage('video/mp4');

      let failed: FailedPage[] = [];
      for (let run = 0; run < 4; run++) {
        failed = failed.concat(await reconcile());
        await settleQueued(async (job) => {
          await runPullPipeline({ pageId: job.data.pageId, contentHash: HASH }, NO_WAIT);
          await boss.complete('pull-verify', job.id, { success: true });
        });
      }

      expect(failed).toEqual([]);
      const page = await readPage(pageId);
      expect(page.processingStatus).toBe('visual');
      expect(page.extractionMetadata).toMatchObject({ duration: 10, width: 640, height: 480 });
    });
  });

  describe('setPageVideoProcessed (real Postgres)', () => {
    it('leaves the status alone: a late video-process job must not overwrite a newer attempt', async () => {
      const pageId = await insertFilePage('video/mp4', 'pending');

      await setPageVideoProcessed(pageId, { duration: 10 });

      expect(await readPage(pageId)).toMatchObject({
        processingStatus: 'pending',
        extractionMetadata: { duration: 10 },
      });
    });

    it('keeps the thumbnail an earlier attempt made when this one made none', async () => {
      const pageId = await insertFilePage('video/mp4', 'visual');
      await setPageVideoProcessed(pageId, { duration: 9, thumbnailKey: 'cache/x/thumbnail.webp' });

      await setPageVideoProcessed(pageId, { duration: 10, thumbnailKey: undefined });

      expect((await readPage(pageId)).extractionMetadata).toEqual({ duration: 10, thumbnailKey: 'cache/x/thumbnail.webp' });
    });
  });

  describe('setPageVisual (real Postgres)', () => {
    it('takes back "too large" when a later attempt worked, and nothing else', async () => {
      const pageId = await insertFilePage('image/png', 'processing');
      await setPageTooLargeToExtract(pageId, { sizeBytes: 5 });
      await setPageVisual(pageId);
      expect(await readPage(pageId)).toMatchObject({ processingStatus: 'visual', extractionMetadata: null });

      await setPageVideoProcessed(pageId, { duration: 10 });
      await setPageVisual(pageId);
      expect((await readPage(pageId)).extractionMetadata).toEqual({ duration: 10 });
    });
  });

  describe('a failure whose message Postgres cannot store', () => {
    // JSON.parse quotes the bytes it choked on, so a JSON file holding NULs
    // produces an error message holding NULs.
    const parseError = (() => {
      try {
        JSON.parse('{"a": \0\0}');
      } catch (error) {
        return error as Error;
      }
      throw new Error('expected JSON.parse to throw');
    })();

    it('still marks the page failed', async () => {
      expect(parseError.message).toContain('\0');
      const pageId = await insertFilePage('application/json', 'processing');

      await setPageFailed(pageId, parseError.message);

      expect((await readPage(pageId)).processingStatus).toBe('failed');
    });

    it.each([
      ['NUL characters', parseError],
      ['half a surrogate pair', new SyntaxError('Unexpected token, "\ud83d" is not valid JSON')],
    ])('is recorded by pg-boss, given %s', async (_name, error) => {
      const id = await boss.send('ingest-file', { fileId: 'pg_none' }, { retryLimit: 0 });
      await boss.fetch('ingest-file');

      // pg-boss does not await this call in its worker, so a rejection here is an
      // unhandled rejection that takes the whole processor down.
      await expect(boss.fail('ingest-file', id!, toStorableError(error))).resolves.toBeDefined();

      expect((await boss.getJobById('ingest-file', id!))?.state).toBe('failed');
      await boss.deleteJob('ingest-file', id!);
    });
  });

  describe('what the reconciler reports when attempts run out (real pg-boss)', () => {
    async function exhaust(settle: (job: PgBoss.Job<{ pageId: string }>) => Promise<void>) {
      const pageId = await insertFilePage('video/mp4', 'processing');
      for (let run = 0; run < 3; run++) {
        expect(await reconcile()).toEqual([]);
        await settleQueued(settle);
      }
      const failed = await reconcile();
      expect((await readPage(pageId)).processingStatus).toBe('failed');
      return failed.find((page) => page.pageId === pageId);
    }

    it('says the job finished without recording a status', async () => {
      const page = await exhaust(async (job) => {
        await boss.complete('pull-verify', job.id, { success: true });
      });
      expect(page).toMatchObject({
        reason: 'attempts-exhausted',
        status: 'processing',
        mimeType: 'video/mp4',
        lastAttempt: 'pull-verify completed without recording a final status',
      });
    });

    it('names the error without repeating its message', async () => {
      const page = await exhaust(async (job) => {
        const error = Object.assign(new TypeError('secret-file-name.pdf: secret contents'), { code: 'ECONNREFUSED' });
        await boss.fail('pull-verify', job.id, error);
      });
      expect(page?.lastAttempt).toBe('pull-verify threw TypeError (code ECONNREFUSED)');
      expect(JSON.stringify(page)).not.toContain('secret');
    });

    it('says the worker died or overran when pg-boss expired the job', async () => {
      const page = await exhaust(async (job) => {
        await exec(`UPDATE pgboss.job SET started_on = now() - interval '1 hour' WHERE id = $1`, [job.id]);
        await boss.expire();
      });
      expect(page?.lastAttempt).toBe('pull-verify expired while active (worker died or overran its time limit)');
    });

    it('says the processor was shutting down', async () => {
      const page = await exhaust(async (job) => {
        await boss.fail('pull-verify', job.id, { value: 'pg-boss shut down while active' });
      });
      expect(page?.lastAttempt).toBe('pull-verify was cut off by a processor shutdown');
    });

    it('says no job ever ran', async () => {
      const pageId = await insertFilePage('video/mp4');
      await exec('UPDATE pages SET "filePath" = NULL WHERE id = $1', [pageId]);
      const failed = await reconcile();
      expect(failed.find((page) => page.pageId === pageId)).toMatchObject({
        reason: 'missing-content-hash',
        lastAttempt: 'no job on record',
      });
    });
  });
});
