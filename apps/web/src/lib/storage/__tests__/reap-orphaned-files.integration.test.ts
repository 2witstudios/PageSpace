/**
 * Deleting files gives their space back: the whole cleanup against a real
 * Postgres, with the processor's storage as a set of hashes. Everything else the
 * unit test mocks is real here, as a query that never ran is what went unnoticed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { files } from '@pagespace/db/schema/storage';
import { factories } from '@pagespace/db/test/factories';
import { calculateActualStorageUsage } from '@pagespace/lib/services/storage-limits';

vi.mock('@pagespace/lib/services/validated-service-token', () => ({
  createSystemFileDeleteToken: async () => ({ token: 'token' }),
}));

import { reapOrphanedFiles } from '../reap-orphaned-files';

let userId: string;
let driveId: string;
let hashes: string[];
let stored: Set<string>;
let storageDown: Set<string>;

/** A file nobody uses any more: its page was deleted. */
async function deletedFile(sizeBytes: number, { bytesLeft = true } = {}): Promise<string> {
  const id = randomBytes(32).toString('hex');
  hashes.push(id);
  if (bytesLeft) stored.add(id);
  await db.insert(files).values({ id, driveId, createdBy: userId, sizeBytes, storagePath: id });
  return id;
}
const used = async () => (await db.select({ bytes: users.storageUsedBytes }).from(users).where(eq(users.id, userId)))[0].bytes;
const records = async () => (await db.select({ id: files.id }).from(files).where(inArray(files.id, hashes))).map(({ id }) => id);

beforeEach(async () => {
  hashes = [];
  stored = new Set();
  storageDown = new Set();
  userId = (await factories.createUser({ storageUsedBytes: 600 })).id;
  driveId = (await factories.createDrive(userId)).id;
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
    const hash = String(url).split('/').pop() as string;
    if (storageDown.has(hash)) return new Response('storage is down', { status: 500 });
    stored.delete(hash);
    // Storage answers the same for an object that was not there.
    return Response.json({ success: true });
  }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await db.delete(files).where(inArray(files.id, hashes));
  await db.delete(users).where(eq(users.id, userId));
});

describe('reapOrphanedFiles', () => {
  it.each([1, 3])('removes %i deleted file(s) and gives the space back', async (count) => {
    for (let i = 0; i < count; i++) await deletedFile(200);

    const result = await reapOrphanedFiles(db, { fileIds: hashes });

    expect(result).toEqual({ orphansFound: count, physicalFilesDeleted: count, dbRecordsDeleted: count, failedPhysicalDeletes: [] });
    expect(stored.size).toBe(0);
    expect(await records()).toEqual([]);
    expect(await used()).toBe(600 - 200 * count);
  });

  it('clears what earlier runs left, records whose bytes are gone', async () => {
    await deletedFile(200, { bytesLeft: false });
    await deletedFile(400, { bytesLeft: false });

    const result = await reapOrphanedFiles(db, { fileIds: hashes });

    expect(result.failedPhysicalDeletes).toEqual([]);
    expect(await records()).toEqual([]);
    expect(await used()).toBe(0);
    expect(await calculateActualStorageUsage(userId)).toBe(0);
  });

  it('keeps the record and the space of a file storage could not remove, and goes on with the rest', async () => {
    const [stuck, fine] = [await deletedFile(200), await deletedFile(400)];
    storageDown.add(stuck);

    expect(await reapOrphanedFiles(db, { fileIds: hashes })).toMatchObject({ dbRecordsDeleted: 1, failedPhysicalDeletes: [stuck] });
    expect(await records()).toEqual([stuck]);
    expect(stored.has(fine)).toBe(false);
    expect(await used()).toBe(200);

    storageDown.clear();
    await reapOrphanedFiles(db, { fileIds: hashes });
    expect(await records()).toEqual([]);
    expect(await used()).toBe(0);
  });

  it('gives the space of a file back once when two runs find it', async () => {
    await deletedFile(200);

    await Promise.all([reapOrphanedFiles(db, { fileIds: hashes }), reapOrphanedFiles(db, { fileIds: hashes })]);

    expect(await records()).toEqual([]);
    expect(await used()).toBe(400);
  });

  // reconcile-storage runs meanwhile and sets the space used to what the records add up to.
  it('gives the space back with each record, so the two agree at every moment', async () => {
    for (let i = 0; i < 3; i++) await deletedFile(200);
    const seen: Array<[number, number]> = [];
    const answer = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    vi.mocked(fetch).mockImplementation(async (...request) => {
      seen.push([await used(), await calculateActualStorageUsage(userId)]);
      return answer(...request);
    });

    await reapOrphanedFiles(db, { fileIds: hashes });

    expect(seen).toEqual([[600, 600], [400, 400], [200, 200]]);
    expect(await used()).toBe(0);
  });
});
