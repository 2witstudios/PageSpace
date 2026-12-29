// @vitest-environment node
/**
 * Whose stored files an upload may reuse or a channel message may attach, asked of real pages and permissions.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { createId } from '@paralleldrive/cuid2';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { mcpTokenDrives } from '@pagespace/db/schema/members';
import { filePages, files } from '@pagespace/db/schema/storage';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import type { MCPAuthResult, SessionAuthResult } from '@/lib/auth';
import { ensureTestDb } from '@/test/ensure-test-db';
import { canAttachStoredFiles, canReuseDriveFile } from '../stored-file-access';

let owner: string;
let member: string;
let driveId: string;
let otherDriveId: string;
let channelId: string;
/** The owner's key, limited to the first drive. */
let key: MCPAuthResult;
const made: string[] = [];

const as = (userId: string) => ({
  userId, tokenType: 'session', tokenVersion: 0, sessionId: 'test', role: 'user', adminRoleVersion: 0,
}) as SessionAuthResult;

/** A file the owner stored, shown by one page of the drive. */
async function storedOnPage(page: { isPrivate?: boolean; isTrashed?: boolean }, inDrive = driveId): Promise<string> {
  const hash = randomBytes(32).toString('hex');
  made.push(hash);
  await db.insert(files).values({ id: hash, driveId: inDrive, sizeBytes: 10, mimeType: 'image/png', storagePath: hash, createdBy: owner });
  const { id: pageId } = await factories.createPage(inDrive, { type: 'FILE', contentHash: hash, filePath: hash, createdBy: owner, ...page });
  await db.insert(filePages).values({ fileId: hash, pageId, linkedBy: owner });
  return hash;
}

beforeAll(async () => {
  await ensureTestDb();
  owner = (await factories.createUser()).id;
  member = (await factories.createUser()).id;
  driveId = (await factories.createDrive(owner)).id;
  await factories.createDriveMember(driveId, member, { role: 'MEMBER', acceptedAt: new Date() });
  otherDriveId = (await factories.createDrive(owner)).id;
  channelId = (await factories.createPage(driveId, { type: 'CHANNEL' })).id;
  const [token] = await db
    .insert(mcpTokens)
    .values({ userId: owner, tokenHash: createId(), tokenPrefix: 'mcp_test', name: 'Key', isScoped: true })
    .returning();
  await db.insert(mcpTokenDrives).values({ tokenId: token.id, driveId, role: 'MEMBER' });
  key = {
    tokenType: 'mcp', userId: owner, tokenId: token.id, allowedDriveIds: [driveId],
    role: 'user', tokenVersion: 0, adminRoleVersion: 0, authentication: null,
  };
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

describe('attaching a stored file to a channel message', () => {
  it("is refused to a key for its owner's file in a drive the key does not cover", async () => {
    const elsewhere = await storedOnPage({}, otherDriveId);
    expect(await canAttachStoredFiles(key, channelId, [elsewhere])).toBe(false);
    expect(await canReuseDriveFile(key, elsewhere, driveId)).toBe(false);
    // The owner, signed in, can.
    expect(await canAttachStoredFiles(as(owner), channelId, [elsewhere])).toBe(true);
  });

  it('is allowed to a key for a file on a page it can see', async () => {
    expect(await canAttachStoredFiles(key, channelId, [await storedOnPage({})])).toBe(true);
  });

  it('is allowed to a key for a file uploaded to that channel, wherever it was stored first', async () => {
    const uploadedHere = await storedOnPage({}, otherDriveId);
    await db.insert(filePages).values({ fileId: uploadedHere, pageId: channelId, linkedBy: owner });
    expect(await canAttachStoredFiles(key, channelId, [uploadedHere])).toBe(true);
    // One good file does not carry another.
    expect(await canAttachStoredFiles(key, channelId, [uploadedHere, await storedOnPage({}, otherDriveId)])).toBe(false);
  });
});
