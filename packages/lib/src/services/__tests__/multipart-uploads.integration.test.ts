/**
 * Multipart upload rows against a real Postgres: what only the database can show, which is that
 * two uploads started at once can't both take the last slot or the last space, and that each
 * step moves a row on once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { organizations } from '@pagespace/db/schema/organizations';
import { files, pendingUploads } from '@pagespace/db/schema/storage';
import { driveBackupFiles, driveBackups } from '@pagespace/db/schema/versioning';
import { factories } from '@pagespace/db/test/factories';
import {
  beatMultipartVerification,
  cancelMultipartUpload,
  claimExpiredMultipartUpload,
  claimSilentVerifications,
  completeMultipartUploadInTx,
  deleteExpiredMultipartUpload,
  failMultipartUpload,
  findMultipartUpload,
  holdContent,
  isContentBeingStored,
  listExpiredMultipartUploads,
  listUnownedCopies,
  liveUploadIds,
  markMultipartVerifying,
  markUnownedCopy,
  recordVerifiedContent,
  recordPublishing,
  removeUnownedCopy,
  reserveMultipartUpload,
  reservedUploadBytes,
  touchMultipartUpload,
} from '../multipart-uploads';
import { cancelPendingUpload, releasePendingUpload } from '../pending-uploads';
import { pendingUploadsRepository } from '../pending-uploads';

const PROOF = 'c'.repeat(64);
const HOUR = 60 * 60 * 1000;
let userIds: string[] = [];
let userId: string;

beforeEach(async () => {
  userId = (await factories.createUser()).id;
  userIds = [userId];
});
afterEach(async () => {
  await db.delete(users).where(inArray(users.id, userIds));
});

const reserve = (over: Partial<Parameters<typeof reserveMultipartUpload>[0]> = {}) => reserveMultipartUpload({
  id: createId(),
  userId,
  fileSize: 100,
  filename: 'video.mp4',
  mimeType: 'video/mp4',
  target: { type: 'conversation', conversationId: 'c1' },
  scopedTokenId: null,
  payer: { kind: 'user', userId: over.userId ?? userId },
  quotaBytes: 1000,
  maxConcurrentUploads: 3,
  ...over,
});

async function started(over: Parameters<typeof reserve>[0] = {}) {
  const reserved = await reserve(over);
  if (!reserved.ok) throw new Error(reserved.reason);
  return reserved.upload;
}

const row = async (id: string) => (await db.select().from(pendingUploads).where(eq(pendingUploads.id, id)))[0];

describe('reserving', () => {
  it('of many uploads started at once, starts only as many as there are slots', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => reserve()));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.filter((r) => !r.ok && r.reason === 'too_many_uploads')).toHaveLength(5);
  });

  it('of many uploads started at once, starts only as many as there is space for', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => reserve({ fileSize: 400, maxConcurrentUploads: 50 })));
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(results.filter((r) => !r.ok && r.reason === 'no_space')).toHaveLength(4);
  });

  it('counts what is stored, and takes the payer\'s space when someone else uploads', async () => {
    const payer = (await factories.createUser({ storageUsedBytes: 700 })).id;
    userIds.push(payer);
    const paidByOther = { payer: { kind: 'user', userId: payer } as const };

    expect((await reserve({ ...paidByOther, fileSize: 301 })).ok).toBe(false);
    expect((await reserve({ ...paidByOther, fileSize: 300 })).ok).toBe(true);
    expect(await reservedUploadBytes({ kind: 'user', userId: payer })).toBe(300);
    expect(await reservedUploadBytes({ kind: 'user', userId })).toBe(0);
  });

  it('members uploading into an org at once share its space', async () => {
    const [org] = await db.insert(organizations).values({ name: 'Northwind', slug: `northwind-${createId()}`, ownerId: userId }).returning();
    try {
      const payer = { kind: 'org', orgId: org.id } as const;
      const other = (await factories.createUser()).id;
      userIds.push(other);
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
        reserve({ payer, userId: i % 2 ? other : userId, fileSize: 400, maxConcurrentUploads: 50 })));
      expect(results.filter((r) => r.ok)).toHaveLength(2);
      expect(await reservedUploadBytes(payer)).toBe(800);
    } finally {
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
  });

  it('two people uploading into each other\'s drives at once do not lock each other out', async () => {
    const other = (await factories.createUser()).id;
    userIds.push(other);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      i % 2 ? reserve({ maxConcurrentUploads: 50, fileSize: 1, payer: { kind: 'user', userId: other } })
        : reserve({ userId: other, maxConcurrentUploads: 50, fileSize: 1, payer: { kind: 'user', userId } })));
    expect(results.every((r) => r.ok)).toBe(true);
  });

  it('a file being checked keeps its space but frees its slot, for small uploads too', async () => {
    const upload = await started({ maxConcurrentUploads: 1 });
    expect((await reserve({ maxConcurrentUploads: 1 })).ok).toBe(false);
    await markMultipartVerifying(upload.id, PROOF);

    expect(await reservedUploadBytes({ kind: 'user', userId })).toBe(100);
    expect(await pendingUploadsRepository.reserveIfUnderLimit({ id: createId(), userId, fileSize: 1, maxConcurrentUploads: 1, now: new Date() })).toBe(true);
  });

  it('an expired upload holds neither', async () => {
    await started({ now: new Date(Date.now() - 25 * HOUR), fileSize: 1000 });
    expect((await reserve({ fileSize: 1000, maxConcurrentUploads: 1 })).ok).toBe(true);
  });
});

describe('the steps', () => {
  it('is found only by its owner, and not once expired', async () => {
    const upload = await started();
    expect((await findMultipartUpload(upload.id, userId))?.id).toBe(upload.id);
    expect(await findMultipartUpload(upload.id, 'someone-else')).toBeNull();
    expect(await findMultipartUpload(upload.id, userId, new Date(Date.now() + 25 * HOUR))).toBeNull();
  });

  it('activity moves the expiry on, until the week is over', async () => {
    const upload = await started();
    const at = (hours: number) => new Date(upload.createdAt.getTime() + hours * HOUR);
    await touchMultipartUpload(upload, at(20));
    expect((await row(upload.id)).expiresAt).toEqual(at(44));
    for (const hours of [40, 60, 80, 100, 120, 140, 160]) await touchMultipartUpload(upload, at(hours));
    expect((await row(upload.id)).expiresAt).toEqual(at(168));
  });

  it('only the first of two finishes moves it on, and no part can be added after', async () => {
    const upload = await started();
    expect((await Promise.all([markMultipartVerifying(upload.id, PROOF), markMultipartVerifying(upload.id, PROOF)])).sort()).toEqual([false, true]);
    expect(await touchMultipartUpload(upload)).toBe(false);
  });

  it('keeps its first outcome', async () => {
    const upload = await started();
    await markMultipartVerifying(upload.id, PROOF);
    await recordVerifiedContent(upload.id, { contentHash: 'a'.repeat(64), detectedMimeType: 'video/mp4' });
    await db.transaction((tx) => completeMultipartUploadInTx(tx, upload.id, 'page-1'));

    await failMultipartUpload(upload.id, 'too late');
    expect(await cancelMultipartUpload(upload.id, userId)).toMatchObject({ cancelled: false, upload: { status: 'done' } });
    expect(await row(upload.id)).toMatchObject({ status: 'done', resultId: 'page-1', error: null });
  });

  it('a cancel is the owner\'s alone, and leaves an expired row for the sweep', async () => {
    const upload = await started();
    expect(await cancelMultipartUpload(upload.id, 'someone-else')).toEqual({ cancelled: false, upload: null });
    expect((await row(upload.id)).status).toBe('uploading');

    expect((await cancelMultipartUpload(upload.id, userId)).cancelled).toBe(true);
    expect(await findMultipartUpload(upload.id)).toBeNull();
    expect(await markMultipartVerifying(upload.id, PROOF)).toBe(false);
    expect(await reservedUploadBytes({ kind: 'user', userId })).toBe(0);
    expect((await listExpiredMultipartUploads(new Date(Date.now() + 1), 1000)).map((u) => u.id)).toContain(upload.id);
  });
});

describe('looking after them', () => {
  it('a check nobody works on is claimed by one process only', async () => {
    const upload = await started();
    await markMultipartVerifying(upload.id, PROOF, new Date(Date.now() - HOUR));
    const claims = await Promise.all(Array.from({ length: 4 }, () => claimSilentVerifications(new Date(Date.now() - HOUR / 2))));
    expect(claims.flat().filter((id) => id === upload.id)).toHaveLength(1);
  });

  it('a check with a recent heartbeat is left alone', async () => {
    const upload = await started();
    await markMultipartVerifying(upload.id, PROOF);
    expect(await claimSilentVerifications(new Date(Date.now() - HOUR))).not.toContain(upload.id);
  });

  it('the small-upload reaper leaves its row, whose parts have to go first', async () => {
    const upload = await started({ now: new Date(Date.now() - 48 * HOUR) });
    await pendingUploadsRepository.deleteExpired(new Date());
    expect(await row(upload.id)).toBeDefined();

    expect(await deleteExpiredMultipartUpload(upload.id, new Date())).toBe(true);
    expect(await row(upload.id)).toBeUndefined();
  });

  it('once it has expired, only the sweep can have it', async () => {
    const upload = await started();
    expect(await claimExpiredMultipartUpload(upload.id, new Date())).toBe(false);

    const later = new Date(Date.now() + 25 * HOUR);
    expect(await touchMultipartUpload(upload, later)).toBe(false);
    expect(await markMultipartVerifying(upload.id, PROOF, later)).toBe(false);
    expect(await claimExpiredMultipartUpload(upload.id, later)).toBe(true);
    // Not even by a process whose clock is behind.
    expect(await touchMultipartUpload(upload)).toBe(false);
    expect(await markMultipartVerifying(upload.id, PROOF)).toBe(false);
  });

  it('a live row is neither deleted as expired nor called dead', async () => {
    const upload = await started();
    expect(await deleteExpiredMultipartUpload(upload.id, new Date())).toBe(false);
    expect(await liveUploadIds([upload.id, 'unknown'])).toEqual(new Set([upload.id]));
  });
});

describe('a copy that nothing owns', () => {
  let hash: string;
  beforeEach(() => { hash = createId().replace(/[^a-f0-9]/g, '').padEnd(64, '0'); });
  afterEach(() => db.delete(files).where(eq(files.id, hash)));

  /** An upload being checked, whose job last gave a sign of life an hour ago. */
  async function checking() {
    const upload = await started({ maxConcurrentUploads: 50 });
    await markMultipartVerifying(upload.id, PROOF, new Date(Date.now() - HOUR));
    await recordVerifiedContent(upload.id, { contentHash: hash, detectedMimeType: 'video/mp4' });
    return upload.id;
  }
  const waiting = async () => (await listUnownedCopies(new Date(Date.now() - HOUR / 2))).map((copy) => copy.id);

  it.each([
    ['is refused', (id: string) => failMultipartUpload(id, 'no space')],
    ['is cancelled', (id: string) => cancelMultipartUpload(id, userId)],
    ['expires', (id: string) => db.update(pendingUploads).set({ expiresAt: new Date(Date.now() - HOUR) }).where(eq(pendingUploads.id, id))],
  ])('is found and removed when its upload %s, and only then can the row go', async (_how, end) => {
    const id = await checking();
    expect(await markUnownedCopy(id, hash)).toBe(true);
    expect(await waiting()).not.toContain(id);
    await end(id);
    expect(await waiting()).toContain(id);

    const later = new Date(Date.now() + 48 * HOUR);
    expect((await listExpiredMultipartUploads(later, 1000)).map((u) => u.id)).not.toContain(id);
    expect(await deleteExpiredMultipartUpload(id, later)).toBe(false);

    await expect(removeUnownedCopy(id, hash, () => Promise.reject(new Error('storage is down')))).rejects.toThrow('storage is down');
    expect(await waiting()).toContain(id);

    const remove = vi.fn();
    await removeUnownedCopy(id, hash, remove);
    await removeUnownedCopy(id, hash, remove);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await deleteExpiredMultipartUpload(id, later)).toBe(true);
  });

  it('is left to its job while that is still at work', async () => {
    const id = await checking();
    await markUnownedCopy(id, hash);
    await cancelMultipartUpload(id, userId);
    await beatMultipartVerification(id);
    expect(await waiting()).not.toContain(id);
  });

  it('is not made for an upload that was cancelled', async () => {
    const id = await checking();
    await cancelMultipartUpload(id, userId);
    expect(await markUnownedCopy(id, hash)).toBe(false);
  });

  it('stays when a file owned the bytes before, or does by now', async () => {
    const remove = vi.fn();
    const id = await checking();
    await markUnownedCopy(id, hash);
    await failMultipartUpload(id, 'no');
    await db.insert(files).values({ id: hash, sizeBytes: 1, createdBy: userId });
    await removeUnownedCopy(id, hash, remove);

    const after = await checking();
    expect(await markUnownedCopy(after, hash)).toBe(true);
    expect((await row(after)).unownedCopy).toBe(false);
    await failMultipartUpload(after, 'no');
    await removeUnownedCopy(after, hash, remove);
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    ['a page by its hash', (driveId: string) => factories.createPage(driveId, { type: 'FILE', contentHash: hash })],
    ['a page by its path', (driveId: string) => factories.createPage(driveId, { type: 'FILE', filePath: hash })],
    ['a page by its older path', (driveId: string) => factories.createPage(driveId, { type: 'FILE', filePath: `files/${hash}/original` })],
    ['a file record of another name', (driveId: string) => db.insert(files).values({ id: `file-${hash}`, driveId, sizeBytes: 1, storagePath: hash })],
    ['a backup', async (driveId: string) => {
      const [backup] = await db.insert(driveBackups).values({ driveId, createdBy: userId }).returning();
      await db.insert(driveBackupFiles).values({ backupId: backup.id, fileId: hash, storagePath: hash });
    }],
  ])('stays when only %s needs the bytes, before or by now', async (_what, need) => {
    const [early, id] = [await checking(), await checking()];
    await markUnownedCopy(early, hash);
    await failMultipartUpload(early, 'no');
    await need((await factories.createDrive(userId)).id);

    await markUnownedCopy(id, hash);
    expect((await row(id)).unownedCopy).toBe(false);
    await failMultipartUpload(id, 'no');
    const remove = vi.fn();
    await removeUnownedCopy(early, hash, remove);
    await removeUnownedCopy(id, hash, remove);
    await removeUnownedCopy('gone', hash, remove);
    expect(remove).not.toHaveBeenCalled();
  });

  it('is noted by the second of two uploads too, though the first had put it there', async () => {
    const [first, second] = [await checking(), await checking()];
    await markUnownedCopy(first, hash);
    await markUnownedCopy(second, hash);
    expect((await row(second)).unownedCopy).toBe(true);
  });

  it('passes to another upload of the same file, which removes it if it fails too', async () => {
    const [first, second] = [await checking(), await checking()];
    await markUnownedCopy(first, hash);
    await cancelMultipartUpload(first, userId);
    const remove = vi.fn();
    await removeUnownedCopy(first, hash, remove);
    expect(remove).not.toHaveBeenCalled();

    await failMultipartUpload(second, 'no');
    await removeUnownedCopy(second, hash, remove);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('stays while a single upload publishes the file', async () => {
    const id = await checking();
    await markUnownedCopy(id, hash);
    await failMultipartUpload(id, 'no');
    const single = createId();
    const remove = vi.fn();
    const publish = () => recordPublishing({ id: single, userId, fileSize: 1, contentHash: hash });

    await publish();
    await removeUnownedCopy(id, hash, remove);
    expect(remove).not.toHaveBeenCalled();
    expect(await waiting()).toContain(id);

    await db.update(pendingUploads).set({ expiresAt: new Date(Date.now() - HOUR) }).where(eq(pendingUploads.id, single));
    await publish();
    await removeUnownedCopy(id, hash, remove);
    expect(remove).not.toHaveBeenCalled();

    await releasePendingUpload(single);
    await removeUnownedCopy(id, hash, remove);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('stays while the server stores the file itself, which takes no upload slot', async () => {
    const id = await checking();
    await markUnownedCopy(id, hash);
    await failMultipartUpload(id, 'no');
    const slots = await pendingUploadsRepository.countLiveForUser(userId, new Date());
    const remove = vi.fn();

    const held = await holdContent({ userId, fileSize: 1, contentHash: hash });
    expect(await pendingUploadsRepository.countLiveForUser(userId, new Date())).toBe(slots);
    expect(await db.transaction((tx) => isContentBeingStored(tx, hash))).toBe(true);
    await removeUnownedCopy(id, hash, remove);
    expect(remove).not.toHaveBeenCalled();

    await releasePendingUpload(held);
    expect(await db.transaction((tx) => isContentBeingStored(tx, hash))).toBe(false);
  });

  it('says whether an upload still waits for its check at each sign of life', async () => {
    const id = await checking();
    expect(await beatMultipartVerification(id)).toBe(true);
    await cancelMultipartUpload(id, userId);
    expect(await beatMultipartVerification(id)).toBe(false);
    expect(await beatMultipartVerification('gone')).toBe(false);
  });

  it('is still waited for when the single upload is cancelled while publishing', async () => {
    const [publishing, idle] = [createId(), createId()];
    await recordPublishing({ id: publishing, userId, fileSize: 1, contentHash: hash });
    await db.insert(pendingUploads).values({ id: idle, userId, fileSize: 1, expiresAt: new Date(Date.now() + HOUR) });
    await cancelPendingUpload(publishing);
    await cancelPendingUpload(idle);
    expect((await db.select().from(pendingUploads).where(inArray(pendingUploads.id, [publishing, idle]))).map((r) => r.id)).toEqual([publishing]);
  });

  it('stays when a single upload finishes between two of the questions asked', async () => {
    const id = await checking();
    await markUnownedCopy(id, hash);
    await failMultipartUpload(id, 'no');
    const single = createId();
    await recordPublishing({ id: single, userId, fileSize: 1, contentHash: hash });

    // The reads that follow the one update decide. The upload finishes before the second of them.
    const real = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce((run) => real(async (tx) => {
      let reads = -1;
      const beforeRead = async () => {
        if (reads >= 0) reads += 1;
        if (reads !== 2) return;
        await db.insert(files).values({ id: hash, sizeBytes: 1, createdBy: userId });
        await releasePendingUpload(single);
      };
      return run(new Proxy(tx, {
        get(target, name, receiver) {
          if (name === 'update') { reads = Math.max(reads, 0); return target.update.bind(target); }
          if (name === 'execute') return async (query: Parameters<typeof target.execute>[0]) => { await beforeRead(); return target.execute(query); };
          if (name === 'select') return (fields: { id: typeof pendingUploads.id }) => ({ from: (table: typeof pendingUploads) => ({ where: (where: ReturnType<typeof eq>) => {
            const rows = beforeRead().then(() => target.select(fields).from(table).where(where));
            return Object.assign(rows, { limit: (n: number) => rows.then((all) => all.slice(0, n)) });
          } }) });
          return Reflect.get(target, name, receiver);
        },
      }));
    }));
    // Counted, not recorded: a failure would print the whole transaction.
    let removals = 0;
    await removeUnownedCopy(id, hash, async () => { removals += 1; });
    spy.mockRestore();
    expect(await db.select().from(files).where(eq(files.id, hash))).toHaveLength(1);
    expect(removals).toBe(0);
  });

  it('is removed before a single upload can publish the file again', async () => {
    const id = await checking();
    await markUnownedCopy(id, hash);
    await failMultipartUpload(id, 'no');
    const order: string[] = [];
    let publishing: Promise<unknown> = Promise.resolve();
    await removeUnownedCopy(id, hash, async () => {
      publishing = recordPublishing({ id: createId(), userId, fileSize: 1, contentHash: hash }).then(() => order.push('published'));
      await new Promise((resolve) => setTimeout(resolve, 200));
      order.push('removed');
    });
    await publishing;
    expect(order).toEqual(['removed', 'published']);
  });

  it('of an upload whose row is gone is removed by its job, unless something else needs it', async () => {
    const remove = vi.fn();
    const other = await checking();
    await removeUnownedCopy('gone', hash, remove);
    expect(remove).not.toHaveBeenCalled();
    await failMultipartUpload(other, 'no');
    await removeUnownedCopy('gone', hash, remove);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('is owned once its upload is done', async () => {
    const id = await checking();
    await markUnownedCopy(id, hash);
    await db.transaction((tx) => completeMultipartUploadInTx(tx, id, 'page-1'));
    expect((await row(id)).unownedCopy).toBe(false);
  });
});
