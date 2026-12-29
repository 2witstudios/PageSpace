// @vitest-environment node
/**
 * Whose stored files an upload may reuse, asked of real pages and permissions.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { files } from '@pagespace/db/schema/storage';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import type { SessionAuthResult } from '@/lib/auth';
import { ensureTestDb } from '@/test/ensure-test-db';
import { canReuseDriveFile } from '../stored-file-access';

let owner: string;
let member: string;
let driveId: string;
const made: string[] = [];

const as = (userId: string) => ({
  userId, tokenType: 'session', tokenVersion: 0, sessionId: 'test', role: 'user', adminRoleVersion: 0,
}) as SessionAuthResult;

/** A file the owner stored, shown by one page of the drive. */
async function storedOnPage(page: { isPrivate?: boolean; isTrashed?: boolean }): Promise<string> {
  const hash = randomBytes(32).toString('hex');
  made.push(hash);
  await db.insert(files).values({ id: hash, driveId, sizeBytes: 10, mimeType: 'image/png', storagePath: hash, createdBy: owner });
  await factories.createPage(driveId, { type: 'FILE', contentHash: hash, filePath: hash, createdBy: owner, ...page });
  return hash;
}

beforeAll(async () => {
  await ensureTestDb();
  owner = (await factories.createUser()).id;
  member = (await factories.createUser()).id;
  driveId = (await factories.createDrive(owner)).id;
  await factories.createDriveMember(driveId, member, { role: 'MEMBER', acceptedAt: new Date() });
});

afterAll(async () => {
  await db.delete(files).where(inArray(files.id, made));
  await deleteDrives(eq(drives.ownerId, owner));
  await db.delete(users).where(inArray(users.id, [owner, member]));
});

describe('reusing a file stored in the drive', () => {
  it('is allowed to a member who can see its page', async () => {
    expect(await canReuseDriveFile(as(member), await storedOnPage({}), driveId)).toBe(true);
  });

  it('is refused to a member when its only page is private, and allowed to the person who stored it', async () => {
    const hash = await storedOnPage({ isPrivate: true });
    expect(await canReuseDriveFile(as(member), hash, driveId)).toBe(false);
    expect(await canReuseDriveFile(as(owner), hash, driveId)).toBe(true);
  });

  it('is refused when its only page is in the trash', async () => {
    expect(await canReuseDriveFile(as(member), await storedOnPage({ isTrashed: true }), driveId)).toBe(false);
  });
});
