import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { files, pendingUploads } from '@pagespace/db/schema/storage';
import { factories } from '@pagespace/db/test/factories';
import { ceremonyAuthentication } from '@pagespace/lib/auth/authentication-evidence';
import { sessionService } from '@pagespace/lib/auth/session-service';
import type { Browser, Page } from '@playwright/test';
import { test, expect } from '../fixtures/auth.fixture';
import { consentCookie } from '../fixtures/consent.fixture';
import { hydrated, imagoPath } from '../fixtures/imago.fixture';
import { getSeedState } from '../fixtures/seed-state';

const requiredEnv = [
  'DATABASE_URL',
];

const getBucketName = () =>
  process.env.BUCKET_NAME ?? process.env.TIGRIS_BUCKET ?? process.env.S3_BUCKET ?? '';

const hasRealStorageEnv = () =>
  process.env.E2E_REAL_STORAGE === '1' &&
  requiredEnv.every((key) => Boolean(process.env[key]));

const canCleanupS3Objects = () =>
  Boolean(
    process.env.AWS_ACCESS_KEY_ID &&
      process.env.AWS_SECRET_ACCESS_KEY &&
      process.env.AWS_ENDPOINT_URL_S3 &&
      getBucketName()
  );

const createS3Client = () =>
  new S3Client({
    region: process.env.AWS_REGION ?? 'auto',
    endpoint: process.env.AWS_ENDPOINT_URL_S3,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
    },
  });

const assertSafeE2EBucket = () => {
  const bucket = getBucketName();
  if (/prod/i.test(bucket) && process.env.E2E_REAL_STORAGE_ALLOW_PROD !== '1') {
    throw new Error(
      `Refusing to run real-storage E2E against bucket "${bucket}" without E2E_REAL_STORAGE_ALLOW_PROD=1`
    );
  }
  return bucket;
};

async function readStorageUsedBytes(userId: string): Promise<number> {
  const [user] = await db
    .select({ storageUsedBytes: users.storageUsedBytes })
    .from(users)
    .where(eq(users.id, userId));

  if (!user) throw new Error(`Seed user not found: ${userId}`);
  return user.storageUsedBytes;
}

async function deleteUploadedObjects(contentHash: string): Promise<void> {
  if (!canCleanupS3Objects()) return;

  const bucket = getBucketName();
  const s3 = createS3Client();
  await Promise.all([
    s3.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: `files/${contentHash}/original`,
      })
    ),
    s3.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: `files/${contentHash}/metadata.json`,
      })
    ),
  ]);
}

test.describe('Real storage file uploads', () => {
  test.skip(
    !hasRealStorageEnv(),
    'Set E2E_REAL_STORAGE=1 plus DATABASE_URL and Tigris/S3 env vars to run real storage E2E.'
  );

  test('given real S3 storage, should upload, account, redirect, and fetch original bytes', async ({
    page,
    driveId,
  }) => {
    assertSafeE2EBucket();

    const { userId } = getSeedState();
    const fileName = `pagespace-real-storage-${randomUUID()}.txt`;
    const fileBuffer = Buffer.from(`PageSpace real storage E2E ${randomUUID()}\n`, 'utf-8');
    const expectedContentHash = createHash('sha256').update(fileBuffer).digest('hex');
    const beforeUsedBytes = await readStorageUsedBytes(userId);

    try {
      const csrfResponse = await page.request.get('/api/auth/csrf');
      expect(csrfResponse.status()).toBe(200);
      const { csrfToken } = (await csrfResponse.json()) as { csrfToken: string };

      // 1. Presign a PUT scoped to this exact hash + size.
      const presignResponse = await page.request.post('/api/upload/presign', {
        headers: { 'X-CSRF-Token': csrfToken },
        data: {
          contentHash: expectedContentHash,
          driveId,
          filename: fileName,
          mimeType: 'text/plain',
          fileSize: fileBuffer.length,
        },
      });
      expect(presignResponse.status()).toBe(200);
      const presign = (await presignResponse.json()) as {
        jobId: string;
        url?: string;
        alreadyExists?: boolean;
      };
      expect(presign.jobId).toBeTruthy();

      // 2. Upload the bytes straight to Tigris (skipped on the dedup path).
      if (!presign.alreadyExists) {
        expect(presign.url).toBeTruthy();
        const putResponse = await page.request.put(presign.url!, {
          headers: { 'Content-Type': 'text/plain' },
          data: fileBuffer,
        });
        expect([200, 204]).toContain(putResponse.status());
      }

      // 3. Complete: create the page record from the trusted, presign-reserved slot.
      const completeResponse = await page.request.post('/api/upload/complete', {
        headers: { 'X-CSRF-Token': csrfToken },
        data: { jobId: presign.jobId, title: fileName, parentId: null },
      });
      expect(completeResponse.status()).toBe(200);
      const uploadBody = (await completeResponse.json()) as {
        page?: { id?: string; contentHash?: string; filePath?: string };
      };
      const pageId = uploadBody.page?.id;

      expect(pageId).toBeTruthy();
      expect(uploadBody.page?.contentHash).toBe(expectedContentHash);
      expect(uploadBody.page?.filePath).toBe(expectedContentHash);
      await expect.poll(() => readStorageUsedBytes(userId)).toBeGreaterThanOrEqual(
        beforeUsedBytes + fileBuffer.length
      );

      const viewResponse = await page.request.get(`/api/files/${pageId}/view`, {
        maxRedirects: 0,
      });
      expect(viewResponse.status()).toBe(307);
      const viewLocation = viewResponse.headers()['location'];
      expect(viewLocation).toContain(expectedContentHash);

      const objectResponse = await page.request.get(viewLocation);
      expect(objectResponse.status()).toBe(200);
      expect(Buffer.from(await objectResponse.body()).equals(fileBuffer)).toBe(true);

      const downloadResponse = await page.request.get(`/api/files/${pageId}/download`, {
        maxRedirects: 0,
      });
      expect(downloadResponse.status()).toBe(307);
      const downloadUrl = new URL(downloadResponse.headers()['location']);
      expect(downloadUrl.searchParams.get('response-content-disposition')).toContain('attachment');
      expect(downloadUrl.searchParams.get('response-content-disposition')).toContain(fileName);
    } finally {
      await deleteUploadedObjects(expectedContentHash);
    }
  });
});

/**
 * Files above 64 MB, dropped on a drive in a real browser, sent in parts to real storage and
 * checked by the real processor (.github/workflows/large-uploads.yml runs all of them).
 */
test.describe.serial('Large uploads', () => {
  test.skip(!hasRealStorageEnv(), 'Needs real storage, and the processor running.');
  test.describe.configure({ timeout: 5 * 60_000 });

  const SIZE = 70 * 1024 * 1024 + 123;
  const name = `large-${randomUUID()}.txt`;
  let folder: string;
  let file: string;
  let hash: string;

  test.beforeAll(async () => {
    assertSafeE2EBucket();
    folder = await mkdtemp(path.join(tmpdir(), 'large-upload-'));
    file = path.join(folder, name);
    const line = Buffer.from(`${randomUUID()} the quick brown fox jumps over the lazy dog\n`);
    const block = Buffer.alloc(line.length * 20_000, line);
    const digest = createHash('sha256');
    const out = await open(file, 'w');
    for (let left = SIZE; left > 0; left -= block.length) {
      const chunk = block.subarray(0, Math.min(left, block.length));
      digest.update(chunk);
      await out.write(chunk);
    }
    await out.close();
    hash = digest.digest('hex');
  });
  test.afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
    await deleteUploadedObjects(hash);
  });

  /** A signed-in person on a plan that allows the file, with a drive of their own open. */
  async function personInTheirDrive(browser: Browser, baseURL: string | undefined) {
    const user = await factories.createUser({ subscriptionTier: 'pro', storageUsedBytes: 0, emailVerified: new Date() });
    const drive = await factories.createDrive(user.id);
    const token = await sessionService.createSession({
      authentication: ceremonyAuthentication({ method: 'magic_link' }, Date.now()),
      userId: user.id,
      type: 'user',
      scopes: [],
      expiresInMs: 60 * 60_000,
    });
    const url = new URL(baseURL ?? 'http://127.0.0.1:3000');
    const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
    await context.addCookies([{ name: 'session', value: token, url: url.origin }, consentCookie(url)]);
    const page = await context.newPage();
    await page.goto(imagoPath(drive.id, 'files/browse'));
    await hydrated(page);
    return { page, context, userId: user.id, driveId: drive.id };
  }

  const pick = (page: Page) => page.locator('input[type=file][aria-label="Upload files"]').first().setInputFiles(file);
  const partOf = (url: string) => Number(new URL(url).searchParams.get('partNumber'));

  /** The page the upload became, and the bytes anyone who opens it gets. */
  async function expectStored(page: Page, driveId: string) {
    await expect.poll(async () => (await db.select().from(pages).where(eq(pages.driveId, driveId))).length, { timeout: 3 * 60_000 }).toBe(1);
    const [stored] = await db.select().from(pages).where(eq(pages.driveId, driveId));
    expect(stored).toMatchObject({ title: name, contentHash: hash });
    // A page's own fileSize is a rounded float; the file's is exact.
    expect((await db.select().from(files).where(eq(files.id, hash)))[0].sizeBytes).toBe(SIZE);
    await expect(page.getByText(name).first()).toBeVisible();
    const view = await page.request.get(`/api/files/${stored.id}/view`, { maxRedirects: 0 });
    const bytes = await (await page.request.get(view.headers()['location'])).body();
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(hash);
    // Larger than what the processor extracts text from: kept, opened and downloaded all the same.
    await expect.poll(async () => (await db.select().from(pages).where(eq(pages.id, stored.id)))[0].processingStatus, { timeout: 60_000 }).toBe('visual');
  }

  test('survives a part that fails and a web app that restarts in the middle', async ({ browser, baseURL }) => {
    const restart = process.env.E2E_RESTART_WEB_COMMAND;
    test.skip(!restart, 'Set E2E_RESTART_WEB_COMMAND to a command that restarts the web app and waits for it.');
    const person = await personInTheirDrive(browser, baseURL);
    const seen: number[] = [];
    let restarted = false;
    await person.page.route('**/uploads/staging/**', async (route) => {
      const part = partOf(route.request().url());
      const firstTry = !seen.includes(part);
      seen.push(part);
      if (part === 2 && firstTry) return route.abort('connectionreset');
      if (part === 5 && firstTry) {
        execFileSync('bash', ['-c', restart as string], { stdio: 'inherit' });
        restarted = true;
      }
      return route.continue();
    });

    await pick(person.page);
    await expect(person.page.getByText(/Uploading \d+%/)).toBeVisible();
    await expectStored(person.page, person.driveId);

    expect(restarted).toBe(true);
    expect(seen.filter((part) => part === 2)).toHaveLength(2);
    expect(new Set(seen)).toEqual(new Set([1, 2, 3, 4, 5]));
    expect(await readStorageUsedBytes(person.userId)).toBe(SIZE);
    await person.context.close();
  });

  test('two people uploading the same file each get it, stored and charged once', async ({ browser, baseURL }) => {
    const first = await personInTheirDrive(browser, baseURL);
    const second = await personInTheirDrive(browser, baseURL);
    // The test above stored it already, unless it was skipped.
    const [stored] = await db.select().from(files).where(eq(files.id, hash));
    const before = stored?.createdBy ? await readStorageUsedBytes(stored.createdBy) : 0;
    await Promise.all([pick(first.page), pick(second.page)]);
    await Promise.all([expectStored(first.page, first.driveId), expectStored(second.page, second.driveId)]);

    expect(await db.select().from(files).where(eq(files.id, hash))).toHaveLength(1);
    const charged = (await readStorageUsedBytes(first.userId)) + (await readStorageUsedBytes(second.userId));
    expect(charged).toBe(stored ? 0 : SIZE);
    // Nor is the one who stored it first charged again.
    if (stored?.createdBy) expect(await readStorageUsedBytes(stored.createdBy)).toBe(before);
    await first.context.close();
    await second.context.close();
  });

  test('a cancelled upload leaves nothing', async ({ browser, baseURL }) => {
    const person = await personInTheirDrive(browser, baseURL);
    // The parts never get anywhere.
    await person.page.route('**/uploads/staging/**', () => undefined);
    await pick(person.page);
    await person.page.getByRole('button', { name: 'Cancel' }).click();

    await expect.poll(() => db.select().from(pendingUploads).where(eq(pendingUploads.userId, person.userId))).toEqual([]);
    await expect(person.page.getByText(/Uploading \d+%/)).toBeHidden();
    await expect(person.page.getByText(/Could not upload/)).toBeHidden();
    expect(await db.select().from(pages).where(eq(pages.driveId, person.driveId))).toEqual([]);
    expect(await readStorageUsedBytes(person.userId)).toBe(0);
    await person.context.close();
  });
});
