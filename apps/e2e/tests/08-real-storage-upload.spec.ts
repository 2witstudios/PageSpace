import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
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

/** Files too large for a tab to hold: only the parts looked at may be fetched, and URLs run out meanwhile. */
test.describe('Large files, opened', () => {
  test.skip(!hasRealStorageEnv(), 'Needs real storage.');
  test.describe.configure({ timeout: 3 * 60_000 });
  const MIB = 1024 * 1024;
  const stored: string[] = [];

  test.beforeAll(() => void assertSafeE2EBucket());
  test.afterAll(async () => {
    await Promise.all(stored.map(deleteUploadedObjects));
  });

  /** A file page as an upload leaves it, opened; `sent` adds up what storage sends the browser. */
  async function openFile(browser: Browser, baseURL: string | undefined, name: string, mimeType: string, bytes: Buffer) {
    const hash = createHash('sha256').update(bytes).digest('hex');
    stored.push(hash);
    await createS3Client().send(new PutObjectCommand({ Bucket: getBucketName(), Key: `files/${hash}/original`, Body: bytes }));
    const person = await personInTheirDrive(browser, baseURL);
    const file = await factories.createPage(person.driveId, {
      type: 'FILE', title: name, content: '', originalFileName: name, mimeType, fileSize: bytes.length,
      filePath: hash, contentHash: hash, processingStatus: 'visual',
    });
    const seen = { sent: 0, refused: 0 };
    const expired = new Set<string>();
    const signatures = new Set<string>();
    const signature = (url: string) => new URL(url).searchParams.get('X-Amz-Signature') ?? '';
    const isStored = (url: URL) => url.pathname.endsWith(`/files/${hash}/original`);
    person.page.on('response', (response) => {
      if (!isStored(new URL(response.url()))) return;
      signatures.add(signature(response.url()));
      seen.sent += Number(response.headers()['content-length'] ?? 0);
    });
    await person.page.route(isStored, async (route) => {
      if (!expired.has(signature(route.request().url()))) return route.continue();
      seen.refused++;
      return route.fulfill({ status: 403, headers: { 'Access-Control-Allow-Origin': '*' }, body: 'Request has expired' });
    });
    await person.page.goto(imagoPath(person.driveId, `files/${file.id}`));
    const expireUrls = async () => {
      signatures.forEach((known) => expired.add(known));
      // A URL signed again within the same second is the same URL.
      await new Promise((resolve) => setTimeout(resolve, 1000));
    };
    return { ...person, seen, expireUrls };
  }

  /** `count` pages with a photo's worth of bytes before each page and before its text. */
  function buildPdf(count: number, gap: number): Buffer {
    const parts: Buffer[] = [];
    const offsets: number[] = [];
    let at = 0;
    const add = (part: Buffer | string) => {
      const bytes = Buffer.from(part);
      parts.push(bytes);
      at += bytes.length;
    };
    const object = (n: number, ...body: Array<Buffer | string>) => {
      offsets[n] = at;
      [`${n} 0 obj\n`, ...body, '\nendobj\n'].forEach(add);
    };
    const photo = Buffer.alloc(gap, 'x');
    const filler = (n: number) => object(n, `<</Length ${gap}>>stream\n`, photo, '\nendstream');
    const numbers = Array.from({ length: count }, (_, i) => i);
    add('%PDF-1.4\n');
    object(1, '<</Type/Catalog/Pages 2 0 R>>');
    object(2, `<</Type/Pages/Kids[${numbers.map((i) => `${3 + i * 2} 0 R`).join(' ')}]/Count ${count}>>`);
    for (const i of numbers) {
      const text = `BT /F1 24 Tf 72 700 Td (This is page number ${i + 1}) Tj ET`;
      filler(3 + (count + i) * 2);
      object(3 + i * 2, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${4 + i * 2} 0 R/Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>>>`);
      filler(4 + (count + i) * 2);
      object(4 + i * 2, `<</Length ${text.length}>>stream\n${text}\nendstream`);
    }
    const xref = at;
    const table = offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
    add(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${table}trailer<</Size ${offsets.length}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`);
    return Buffer.concat(parts);
  }

  test('a PDF shows its pages without being fetched whole, after its URL ran out too', async ({ browser, baseURL }) => {
    const bytes = buildPdf(8, 8 * MIB);
    const { page, context, seen, expireUrls } = await openFile(browser, baseURL, 'atlas.pdf', 'application/pdf', bytes);
    await expect(page.getByText('This is page number 1')).toBeVisible({ timeout: 30_000 });

    await expireUrls();
    for (const n of [2, 3]) {
      await page.getByRole('button', { name: 'Next page' }).click();
      await expect(page.getByText(`This is page number ${n}`)).toBeVisible({ timeout: 30_000 });
    }
    expect(seen.refused).toBeGreaterThan(0);
    expect(seen.sent).toBeGreaterThan(MIB);
    expect(seen.sent).toBeLessThan(bytes.length / 10);
    await context.close();
  });

  test('a video can be skipped through, and goes on when its URL runs out', async ({ browser, baseURL }) => {
    const run = process.env.E2E_RUN_WITH_FFMPEG;
    test.skip(!run, 'Set E2E_RUN_WITH_FFMPEG to a command that runs a program where ffmpeg is.');
    const make = '-v error -f lavfi -i testsrc2=size=640x360:rate=30:duration=120,noise=alls=60:allf=t -c:v libvpx -b:v 4M -deadline realtime -cpu-used 8 -f webm -y /tmp/e2e-video.webm';
    // The command runs a program where ffmpeg is, such as `docker exec processor`.
    const bytes = execFileSync('bash', ['-c', `${run} ffmpeg ${make} && ${run} cat /tmp/e2e-video.webm`], { maxBuffer: 500 * MIB });
    expect(bytes.length).toBeGreaterThan(20 * MIB);
    const { page, context, seen, expireUrls } = await openFile(browser, baseURL, 'film.webm', 'video/webm', bytes);
    const video = page.locator('video');
    const at = () => video.evaluate((element: HTMLVideoElement) => ({ time: element.currentTime, ready: element.readyState >= 2 && !element.seeking }));
    const seek = (time: number) => video.evaluate((element: HTMLVideoElement, to) => { element.currentTime = to; }, time);
    await expect(video).toBeVisible({ timeout: 30_000 });

    await seek(100);
    await expect.poll(at, { timeout: 30_000 }).toEqual({ time: 100, ready: true });
    expect(seen.sent).toBeGreaterThan(0);

    await expireUrls();
    await seek(50);
    await expect.poll(at, { timeout: 30_000 }).toEqual({ time: 50, ready: true });
    expect(seen.refused).toBeGreaterThan(0);
    await context.close();
  });

  test('a video the browser cannot play is offered as a download, under its own name', async ({ browser, baseURL }) => {
    const bytes = Buffer.concat([Buffer.from('RIFF....AVI LIST'), Buffer.alloc(MIB, randomUUID())]);
    const { page, context } = await openFile(browser, baseURL, 'holiday 2026.avi', 'video/x-msvideo', bytes);
    await expect(page.getByText(/can’t play this video/)).toBeVisible({ timeout: 30_000 });

    const downloading = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download' }).last().click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe('holiday 2026.avi');
    const folder = await mkdtemp(path.join(tmpdir(), 'download-'));
    await download.saveAs(path.join(folder, 'file'));
    expect((await readFile(path.join(folder, 'file'))).equals(bytes)).toBe(true);
    await rm(folder, { recursive: true, force: true });
    await context.close();
  });
});
