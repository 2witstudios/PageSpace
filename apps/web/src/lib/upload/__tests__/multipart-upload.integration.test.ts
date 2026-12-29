/**
 * Large uploads from start to page, through the real routes, service and finalizer, against a
 * real Postgres. Storage and the processor are stand-ins: the parts "arrive" by being put in
 * `storage`, and `check` does what the processor's job does before it calls the web app back.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import pg from 'pg';
import { db } from '@pagespace/db/db';
import { eq, inArray, like, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { contentBlocks } from '@pagespace/db/schema/content-safety';
import { driveMembers } from '@pagespace/db/schema/members';
import { drives, pages } from '@pagespace/db/schema/core';
import { organizations } from '@pagespace/db/schema/organizations';
import { dmConversations } from '@pagespace/db/schema/social';
import { fileConversations, files, pendingUploads } from '@pagespace/db/schema/storage';
import { factories } from '@pagespace/db/test/factories';
import { MIN_PART_BYTES, partLength } from '@pagespace/lib/services/multipart-upload-core';
import { completeMultipartUploadInTx, markUnownedCopy, recordVerifiedContent, removeUnownedCopy } from '@pagespace/lib/services/multipart-uploads';
import { ensureTestDb } from '@/test/ensure-test-db';

const storage = vi.hoisted(() => ({
  open: new Map<string, { storageUploadId: string; parts: Map<number, number> }>(),
  objects: new Map<string, number>(),
}));
vi.mock('../multipart-storage', () => ({
  createStorageUpload: async (key: string) => {
    storage.open.set(key, { storageUploadId: `s3-${key}`, parts: new Map() });
    return `s3-${key}`;
  },
  signPart: async ({ key, partNumber, size }: { key: string; partNumber: number; size: number }) => `https://storage/${key}?part=${partNumber}&size=${size}`,
  listReceivedParts: async (key: string) => {
    const upload = storage.open.get(key);
    return upload ? [...upload.parts].map(([partNumber, size]) => ({ partNumber, size, etag: 'e' })) : null;
  },
  completeStorageUpload: async (key: string) => {
    storage.objects.set(key, [...(storage.open.get(key)?.parts.values() ?? [])].reduce((a, b) => a + b, 0));
    storage.open.delete(key);
    return true;
  },
  abortStorageUpload: async (key: string) => { storage.open.delete(key); },
  storedObjectSize: async (key: string) => storage.objects.get(key) ?? null,
}));
vi.mock('../s3-effects', () => ({ deleteStoredObject: async (key: string) => { storage.objects.delete(key); } }));
const requestUploadVerification = vi.hoisted(() => vi.fn());
vi.mock('../processor-effects', () => ({ requestUploadVerification }));

const signedIn = vi.hoisted(() => ({ as: null as unknown }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: async () => signedIn.as,
}));

import { POST as start } from '@/app/api/upload/multipart/start/route';
import { POST as parts } from '@/app/api/upload/multipart/parts/route';
import { POST as finish } from '@/app/api/upload/multipart/finish/route';
import { POST as cancel } from '@/app/api/upload/multipart/cancel/route';
import { GET as status } from '@/app/api/upload/multipart/status/route';
import { POST as finalize } from '@/app/api/internal/uploads/finalize/route';
import { startMultipartUpload } from '../multipart-service';

const SIZE = MIN_PART_BYTES + 100;
const PROOF = 'c'.repeat(64);
const key = (jobId: string) => `uploads/staging/${jobId}`;
const marker = createId().replace(/[^a-f0-9]/g, '').padEnd(24, '0').slice(0, 24);
let hashes = 0;
const newHash = () => (marker + (hashes++).toString(16).padStart(4, '0')).padEnd(64, 'f');

let owner: string;
let driveId: string;
let userIds: string[] = [];

beforeAll(ensureTestDb);
beforeEach(async () => {
  vi.stubEnv('SERVICE_API_SECRET', 'secret');
  requestUploadVerification.mockReset();
  userIds = [];
  owner = await person();
  driveId = (await factories.createDrive(owner)).id;
  signIn(owner);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await db.delete(files).where(like(files.id, `${marker}%`));
  await db.delete(contentBlocks).where(like(contentBlocks.contentHash, `${marker}%`));
  await db.delete(users).where(inArray(users.id, userIds));
});

async function person(over: Parameters<typeof factories.createUser>[0] = {}) {
  const { id } = await factories.createUser({ emailVerified: new Date(), storageUsedBytes: 0, ...over });
  userIds.push(id);
  return id;
}
function signIn(userId: string) {
  signedIn.as = { userId, role: 'user', tokenVersion: 0, adminRoleVersion: 0, tokenType: 'session', sessionId: 's1', authentication: null };
}

const call = async (route: (request: Request) => Promise<Response>, body: unknown, headers: Record<string, string> = {}) => {
  const response = await route(new Request('http://localhost/api', { method: 'POST', headers, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};
const statusOf = async (jobId: string) => {
  const response = await status(new Request(`http://localhost/api?jobId=${jobId}`));
  return { status: response.status, body: await response.json() };
};
const startFile = (over: Record<string, unknown> = {}) => call(start, { driveId, filename: 'film.mp4', mimeType: 'video/mp4', fileSize: SIZE, ...over });
const sendAll = (jobId: string) => {
  for (const n of [1, 2]) storage.open.get(key(jobId))?.parts.set(n, partLength(SIZE, n) as number);
};
async function uploaded(over: Record<string, unknown> = {}): Promise<string> {
  const { jobId } = (await startFile(over)).body;
  sendAll(jobId);
  expect((await call(finish, { jobId, proof: PROOF })).status).toBe(202);
  return jobId;
}
const askToFinalize = (uploadId: string, published = true) =>
  call(finalize, { uploadId, published }, { 'x-service-secret': 'secret', 'x-service-user-id': 'any' });
async function check(jobId: string, contentHash = newHash(), detectedMimeType = 'video/mp4', published = true) {
  await recordVerifiedContent(jobId, { contentHash, detectedMimeType });
  return askToFinalize(jobId, published);
}
const usedBytes = async (id: string) => (await db.select({ used: users.storageUsedBytes }).from(users).where(eq(users.id, id)))[0].used;
const pagesIn = (id: string) => db.select().from(pages).where(eq(pages.driveId, id));

describe('a large file into a drive', () => {
  it('becomes a page, charged once, that its uploader is told of', async () => {
    const folder = await factories.createPage(driveId, { type: 'FOLDER' });
    const started = await startFile({ title: 'Our film', parentId: folder.id });
    expect(started).toMatchObject({ status: 200, body: { partSize: MIN_PART_BYTES, partCount: 2 } });
    const { jobId } = started.body;
    expect((await statusOf(jobId)).body).toEqual({ status: 'uploading' });

    const signed = await call(parts, { jobId, partNumbers: [1, 2], includeReceived: true });
    expect(signed.body.parts.map((p: { size: number }) => p.size)).toEqual([MIN_PART_BYTES, 100]);
    expect(signed.body.received).toEqual([]);
    expect(signed.body.headers).toEqual({});
    sendAll(jobId);

    expect(await call(finish, { jobId, proof: PROOF })).toEqual({ status: 202, body: { status: 'verifying' } });
    expect(requestUploadVerification).toHaveBeenCalledTimes(1);
    expect((await db.select().from(pendingUploads).where(eq(pendingUploads.id, jobId)))[0].proof).toBe(PROOF);
    expect(await statusOf(jobId)).toEqual({ status: 202, body: { status: 'verifying' } });
    expect(await pagesIn(driveId)).toHaveLength(1);

    const hash = newHash();
    const answer = await check(jobId, hash);
    expect(answer.body.outcome).toBe('done');

    const done = (await statusOf(jobId)).body;
    expect(done).toMatchObject({
      status: 'done',
      contentHash: hash,
      page: { id: answer.body.pageId, title: 'Our film', originalFileName: 'film.mp4', parentId: folder.id, contentHash: hash, filePath: hash, fileSize: SIZE, mimeType: 'video/mp4', processingStatus: 'pending' },
    });
    expect(await usedBytes(owner)).toBe(SIZE);
  });

  it('a finish or finalize that is repeated changes nothing', async () => {
    const jobId = await uploaded();
    expect((await call(finish, { jobId, proof: PROOF })).status).toBe(202);
    const first = await check(jobId);
    expect(await Promise.all([askToFinalize(jobId), askToFinalize(jobId)])).toEqual([first, first]);
    expect((await call(finish, { jobId, proof: PROOF })).body.status).toBe('done');
    expect((await call(cancel, { jobId })).status).toBe(409);
    expect(await pagesIn(driveId)).toHaveLength(1);
    expect(await usedBytes(owner)).toBe(SIZE);
  });

  it('two finalizations at the same moment make one page', async () => {
    const jobId = await uploaded();
    await recordVerifiedContent(jobId, { contentHash: newHash(), detectedMimeType: 'video/mp4' });
    const answers = await Promise.all([askToFinalize(jobId), askToFinalize(jobId), askToFinalize(jobId)]);
    expect(new Set(answers.map((a) => a.body.pageId)).size).toBe(1);
    expect(await pagesIn(driveId)).toHaveLength(1);
    expect(await usedBytes(owner)).toBe(SIZE);
  });

  it('cannot be finished without a proof of its bytes', async () => {
    const { jobId } = (await startFile()).body;
    sendAll(jobId);
    expect((await call(finish, { jobId })).status).toBe(400);
    expect((await call(finish, { jobId, proof: 'short' })).status).toBe(400);
  });

  it('names the parts that are missing or short, and goes on once they arrive', async () => {
    const { jobId } = (await startFile()).body;
    storage.open.get(key(jobId))?.parts.set(1, 5);
    expect(await call(finish, { jobId, proof: PROOF })).toMatchObject({ status: 409, body: { missingParts: [1, 2] } });
    sendAll(jobId);
    expect((await call(finish, { jobId, proof: PROOF })).status).toBe(202);
  });

  it('finishes when storage had joined the parts for a request whose answer was lost', async () => {
    const { jobId } = (await startFile()).body;
    storage.open.delete(key(jobId));
    expect((await call(finish, { jobId, proof: PROOF })).status).toBe(409);
    storage.objects.set(key(jobId), SIZE);
    expect((await call(finish, { jobId, proof: PROOF })).status).toBe(202);
  });

  it('is still being checked when the processor could not be told', async () => {
    requestUploadVerification.mockRejectedValue(new Error('processor is down'));
    const jobId = await uploaded();
    expect((await statusOf(jobId)).body).toEqual({ status: 'verifying' });
  });
});

describe('the same file from two people', () => {
  it('gives each their own page, and charges only the first', async () => {
    const hash = newHash();
    await check(await uploaded(), hash);
    const second = await person();
    const secondDrive = (await factories.createDrive(second)).id;
    signIn(second);
    const jobId = await uploaded({ driveId: secondDrive });

    expect((await check(jobId, hash)).body.outcome).toBe('done');

    expect(await pagesIn(secondDrive)).toMatchObject([{ contentHash: hash }]);
    expect(await usedBytes(owner)).toBe(SIZE);
    expect(await usedBytes(second)).toBe(0);
    expect(await db.select().from(files).where(eq(files.id, hash))).toMatchObject([{ createdBy: owner }]);
  });
});

describe('who may do what', () => {
  it('someone else\'s upload looks like none at all', async () => {
    const { jobId } = (await startFile()).body;
    signIn(await person());
    expect((await call(parts, { jobId, partNumbers: [1] })).status).toBe(404);
    expect((await call(finish, { jobId, proof: PROOF })).status).toBe(404);
    expect((await call(cancel, { jobId })).status).toBe(404);
    expect((await statusOf(jobId)).status).toBe(404);
    expect(storage.open.has(key(jobId))).toBe(true);
  });

  it('only people who can edit a drive can start one there, in a folder of that drive', async () => {
    const elsewhere = (await factories.createDrive(owner)).id;
    const folder = await factories.createPage(elsewhere, { type: 'FOLDER' });
    expect((await startFile({ parentId: folder.id })).status).toBe(400);
    signIn(await person());
    expect((await startFile()).status).toBe(404);
  });

  it('losing access before the end stops it, at finish and at finalization', async () => {
    const member = await person();
    const [membership] = await db.insert(driveMembers).values({ driveId, userId: member, role: 'ADMIN', acceptedAt: new Date() }).returning();
    signIn(member);
    const checked = await uploaded();
    const unfinished = (await startFile()).body.jobId;
    sendAll(unfinished);
    await db.delete(driveMembers).where(eq(driveMembers.id, membership.id));

    expect((await call(finish, { jobId: unfinished, proof: PROOF })).status).toBe(403);
    expect((await check(checked)).body.outcome).toBe('refused');
    expect((await statusOf(checked)).body).toMatchObject({ status: 'failed', error: expect.stringContaining('permission') });
    expect(await pagesIn(driveId)).toHaveLength(0);
    expect(await usedBytes(owner)).toBe(0);
  });

  it('losing access afterwards hides the page it became', async () => {
    const member = await person();
    const [membership] = await db.insert(driveMembers).values({ driveId, userId: member, role: 'ADMIN', acceptedAt: new Date() }).returning();
    signIn(member);
    const jobId = await uploaded();
    await check(jobId);
    expect((await statusOf(jobId)).body.status).toBe('done');
    await db.delete(driveMembers).where(eq(driveMembers.id, membership.id));

    for (const answer of [await statusOf(jobId), await call(finish, { jobId, proof: PROOF })]) {
      expect(answer.body).toEqual({ status: 'failed', error: expect.stringContaining('do not have access') });
    }
  });

  it('a token for another drive cannot touch it', async () => {
    const { jobId } = (await startFile()).body;
    signedIn.as = { ...(signedIn.as as object), tokenType: 'mcp', tokenId: 't1', allowedDriveIds: ['another-drive'], driveScopes: [] };
    expect((await call(parts, { jobId, partNumbers: [1] })).status).toBe(403);
    expect((await call(cancel, { jobId })).status).toBe(403);
  });

  it('only the processor can finalize', async () => {
    const jobId = await uploaded();
    expect((await call(finalize, { uploadId: jobId, published: true })).status).toBe(403);
    expect((await call(finalize, { uploadId: jobId, published: true }, { 'x-service-secret': 'wrong', 'x-service-user-id': 'u' })).status).toBe(403);
    // Nor before the bytes have been read through.
    expect((await askToFinalize(jobId)).status).toBe(503);
  });
});

describe('limits', () => {
  it('refuses a file over the plan\'s size, or a request for a part that does not exist', async () => {
    expect((await startFile({ fileSize: 1024 ** 4 })).status).toBe(413);
    const { jobId } = (await startFile()).body;
    expect((await call(parts, { jobId, partNumbers: [3] })).status).toBe(400);
  });

  it('space taken while it was being uploaded stops it, leaving nothing behind', async () => {
    const jobId = await uploaded();
    await db.update(users).set({ storageUsedBytes: 500 * 1024 * 1024 }).where(eq(users.id, owner));
    const hash = newHash();
    expect((await check(jobId, hash)).body.outcome).toBe('refused');
    expect((await statusOf(jobId)).body.error).toContain('enough storage');
    expect(await pagesIn(driveId)).toHaveLength(0);
    expect(await db.select().from(files).where(eq(files.id, hash))).toHaveLength(0);
  });
});

/** Until another connection waits for a lock `tx` holds. */
async function someoneWaitsFor(tx: Pick<typeof db, 'execute'>) {
  for (;;) {
    // Not pg_stat_activity: a transaction sees that as it first was.
    const { rows } = await tx.execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

it('into a drive that moves to an organization meanwhile is counted against the organization', async () => {
  const jobId = await uploaded();
  await recordVerifiedContent(jobId, { contentHash: newHash(), detectedMimeType: 'video/mp4' });
  const [org] = await db.insert(organizations).values({ name: 'Northwind', slug: `northwind-${createId()}`, ownerId: owner }).returning();
  try {
    let finalizing: ReturnType<typeof askToFinalize> | undefined;
    await db.transaction(async (tx) => {
      await tx.update(drives).set({ orgId: org.id }).where(eq(drives.id, driveId));
      finalizing = askToFinalize(jobId);
      await someoneWaitsFor(tx);
    });
    // Read with the owner's quota, so it is not charged to anyone: the processor tries again.
    expect((await finalizing)?.status).toBe(503);
    expect(await pagesIn(driveId)).toHaveLength(0);
    expect((await askToFinalize(jobId)).body.outcome).toBe('done');
    expect(await usedBytes(owner)).toBe(0);
  } finally {
    // The drive goes with its owner, once what is still being logged about it is done.
    await db.update(drives).set({ orgId: null }).where(eq(drives.id, driveId));
    await db.delete(organizations).where(eq(organizations.id, org.id));
  }
});

it('one that expires while it is being finalized makes no page', async () => {
  const jobId = await uploaded();
  await recordVerifiedContent(jobId, { contentHash: newHash(), detectedMimeType: 'video/mp4' });
  let finalizing: ReturnType<typeof askToFinalize> | undefined;
  await db.transaction(async (tx) => {
    await tx.update(pendingUploads).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(pendingUploads.id, jobId));
    // Reads the row as it was, then waits for this one.
    finalizing = askToFinalize(jobId);
    await someoneWaitsFor(tx);
  });
  expect((await finalizing)?.body.outcome).toBe('gone');
  expect(await pagesIn(driveId)).toHaveLength(0);
});

/** Fails the queries that read whose drive it is, as a database that is briefly away would. */
function failDriveLookups() {
  const query = pg.Client.prototype.query as (this: unknown, ...args: unknown[]) => unknown;
  return vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: unknown, ...args: unknown[]) {
    const [config, ...rest] = args;
    const asksForDrive = typeof config === 'object' && config !== null && 'text' in config && String(config.text).includes('"orgVisibility"');
    return query.call(this, asksForDrive ? { ...config, text: 'SELECT away' } : config, ...rest);
  } as typeof pg.Client.prototype.query);
}

it('a permission check that could not be made is asked again, not taken for a no', async () => {
  const jobId = await uploaded();
  await recordVerifiedContent(jobId, { contentHash: newHash(), detectedMimeType: 'video/mp4' });
  const away = failDriveLookups();
  try {
    expect((await askToFinalize(jobId)).status).toBe(503);
    expect(away).toHaveBeenCalled();
  } finally {
    away.mockRestore();
  }
  expect((await statusOf(jobId)).body).toEqual({ status: 'verifying' });
  expect((await askToFinalize(jobId)).body.outcome).toBe('done');
  expect(await pagesIn(driveId)).toHaveLength(1);
});

it('a refusal that comes after another finalization made the page answers with that page', async () => {
  const jobId = await uploaded();
  await recordVerifiedContent(jobId, { contentHash: newHash(), detectedMimeType: 'video/mp4' });
  let late: ReturnType<typeof askToFinalize> | undefined;
  const page = await factories.createPage(driveId, { type: 'FILE' });
  await db.transaction(async (tx) => {
    await completeMultipartUploadInTx(tx, jobId, page.id);
    // Reads the row as it was, decides to refuse, then waits for this one.
    late = askToFinalize(jobId, false);
    await someoneWaitsFor(tx);
  });
  expect((await late)?.body).toEqual({ outcome: 'done', pageId: page.id });
});

it('many files finalized at once for one person do not lock each other out', async () => {
  const jobs: string[] = [];
  for (let i = 0; i < 8; i++) jobs.push(await uploaded());
  const answers = await Promise.all(jobs.map((jobId) => check(jobId)));
  expect(answers.map((a) => a.body.outcome)).toEqual(jobs.map(() => 'done'));
  expect(await usedBytes(owner)).toBe(8 * SIZE);
});

describe('blocked content', () => {
  it('is refused if it is blocked now, or was when the processor looked', async () => {
    const hash = newHash();
    await db.insert(contentBlocks).values({ contentHash: hash, category: 'malware', source: 'admin' } as typeof contentBlocks.$inferInsert);
    const blocked = await uploaded();
    expect((await check(blocked, hash)).body.outcome).toBe('refused');
    const keptBack = await uploaded();
    expect((await check(keptBack, newHash(), 'video/mp4', false)).body.outcome).toBe('refused');
    expect(await pagesIn(driveId)).toHaveLength(0);
  });
});

describe('cancelling', () => {
  it('removes the parts and the row, and a finish that comes late finds nothing', async () => {
    const { jobId } = (await startFile()).body;
    sendAll(jobId);
    expect((await call(cancel, { jobId })).status).toBe(200);
    expect(storage.open.has(key(jobId))).toBe(false);
    expect(await db.select().from(pendingUploads).where(eq(pendingUploads.id, jobId))).toHaveLength(0);
    expect((await call(finish, { jobId, proof: PROOF })).status).toBe(404);
    expect((await call(cancel, { jobId })).status).toBe(404);
  });

  it('during the check means no page', async () => {
    const jobId = await uploaded();
    expect((await call(cancel, { jobId })).status).toBe(200);
    expect(storage.objects.has(key(jobId))).toBe(false);
    expect((await check(jobId)).body.outcome).toBe('gone');
    expect(await pagesIn(driveId)).toHaveLength(0);
  });
});

it('cancelled after its bytes were published, its row stays until the processor has removed them', async () => {
  const jobId = await uploaded();
  const hash = newHash();
  await recordVerifiedContent(jobId, { contentHash: hash, detectedMimeType: 'video/mp4' });
  await markUnownedCopy(jobId, hash);
  expect((await call(cancel, { jobId })).status).toBe(200);
  expect((await statusOf(jobId)).status).toBe(404);

  const remove = vi.fn();
  await removeUnownedCopy(jobId, hash, remove);
  expect(remove).toHaveBeenCalledTimes(1);
});

it('a DM attachment is linked to its conversation, with the type found in its bytes', async () => {
  const other = await person();
  const [participant1Id, participant2Id] = [owner, other].sort();
  const [conversation] = await db.insert(dmConversations).values({ participant1Id, participant2Id }).returning();
  const started = await startMultipartUpload({
    request: new Request('http://localhost'), userId: owner, target: { type: 'conversation', conversationId: conversation.id },
    scopedTokenId: null, filename: 'film.bin', mimeType: 'application/octet-stream', fileSize: SIZE,
  });
  const jobId = started.body.jobId as string;
  sendAll(jobId);
  await call(finish, { jobId, proof: PROOF });
  const hash = newHash();

  expect((await check(jobId, hash)).body).toEqual({ outcome: 'done', pageId: null });

  expect((await statusOf(jobId)).body).toMatchObject({ status: 'done', file: { id: hash, originalName: 'film.bin', size: SIZE, mimeType: 'video/mp4', contentHash: hash } });
  expect(await db.select().from(fileConversations).where(eq(fileConversations.fileId, hash))).toMatchObject([{ conversationId: conversation.id }]);
  expect(await usedBytes(owner)).toBe(SIZE);
});

it('without an upload key, starting is refused before anything is reserved', async () => {
  vi.stubEnv('UPLOAD_SIGNING_ACCESS_KEY_ID', 'only-half-of-a-key');
  vi.stubEnv('UPLOAD_SIGNING_SECRET_ACCESS_KEY', '');
  await expect(startMultipartUpload({
    request: new Request('http://localhost'), userId: owner, target: { type: 'drive', driveId, title: 'Film', parentId: null, position: null, afterNodeId: null },
    scopedTokenId: null, filename: 'film.mp4', mimeType: 'video/mp4', fileSize: SIZE,
  })).rejects.toThrow('Uploads are not configured');
  expect(await db.select().from(pendingUploads).where(eq(pendingUploads.userId, owner))).toEqual([]);
});
