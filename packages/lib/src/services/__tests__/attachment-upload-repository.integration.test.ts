/**
 * Which stored files may be attached without uploading them again — REAL Postgres.
 *
 * Locally:
 *     DATABASE_URL=... bun run --filter '@pagespace/lib' test:integration -- src/services/__tests__/attachment-upload-repository.integration.test.ts
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { dmConversations } from '@pagespace/db/schema/social';
import { fileConversations, filePages, files } from '@pagespace/db/schema/storage';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { attachmentUploadRepository } from '../attachment-upload-repository';
import type { AttachmentTarget } from '../attachment-upload-core';

const { canReuseStoredFile, saveFileRecordAndLink } = attachmentUploadRepository;
const made: string[] = [];
const newHash = () => {
  const hash = randomBytes(32).toString('hex');
  made.push(hash);
  return hash;
};

let owner: string;
let other: string;
let driveId: string;
let channel: AttachmentTarget;
let otherChannel: AttachmentTarget;
let conversation: AttachmentTarget;

const record = (id: string, createdBy: string) => ({
  id, driveId, sizeBytes: 10, mimeType: 'image/png', storagePath: id, createdBy, createdAt: new Date(), updatedAt: new Date(),
});
const save = (id: string, userId: string, target: AttachmentTarget, uploadedForThisJob: boolean) =>
  saveFileRecordAndLink({ fileRecord: record(id, userId), target, userId, uploadedForThisJob });
const linkCount = async (id: string) =>
  (await db.select().from(filePages).where(eq(filePages.fileId, id))).length +
  (await db.select().from(fileConversations).where(eq(fileConversations.fileId, id))).length;

beforeAll(async () => {
  owner = (await factories.createUser()).id;
  other = (await factories.createUser()).id;
  driveId = (await factories.createDrive(owner)).id;
  const page = async (): Promise<AttachmentTarget> => ({
    type: 'page', pageId: (await factories.createPage(driveId, { type: 'CHANNEL' })).id, driveId,
  });
  channel = await page();
  otherChannel = await page();
  const [participant1Id, participant2Id] = [owner, other].sort();
  const [dm] = await db.insert(dmConversations).values({ participant1Id, participant2Id }).returning();
  conversation = { type: 'conversation', conversationId: dm.id };
});

afterAll(async () => {
  await db.delete(files).where(inArray(files.id, made));
  await deleteDrives(inArray((await import('@pagespace/db/schema/core')).drives.id, [driveId]));
  await db.delete(users).where(inArray(users.id, [owner, other]));
  await pool.end();
});

describe('attaching a stored file without uploading it', () => {
  it('is refused, writing nothing, when no file record exists', async () => {
    const id = newHash();
    expect(await save(id, other, channel, false)).toEqual({ kind: 'not_linkable' });
    expect(await db.select().from(files).where(eq(files.id, id))).toEqual([]);
  });

  it("is refused for someone else's file, in a channel and in a conversation", async () => {
    const id = newHash();
    await save(id, owner, channel, true);
    for (const target of [otherChannel, conversation]) {
      expect(await canReuseStoredFile({ fileId: id, target, userId: other })).toBe(false);
      expect(await save(id, other, target, false)).toEqual({ kind: 'not_linkable' });
    }
    expect(await linkCount(id)).toBe(1);
  });

  it('is allowed for a file the caller added', async () => {
    const id = newHash();
    await save(id, owner, channel, true);
    expect(await save(id, owner, conversation, false)).toEqual({ kind: 'saved', inserted: false });
    expect(await linkCount(id)).toBe(2);
  });

  it('is allowed where the file is already attached', async () => {
    const id = newHash();
    await save(id, owner, channel, true);
    await save(id, owner, conversation, true);
    for (const target of [channel, conversation]) {
      expect(await canReuseStoredFile({ fileId: id, target, userId: other })).toBe(true);
      expect(await save(id, other, target, false)).toEqual({ kind: 'saved', inserted: false });
    }
  });
});

it("links bytes uploaded for the job, even when someone else's copy is stored", async () => {
  const id = newHash();
  expect(await save(id, owner, channel, true)).toEqual({ kind: 'saved', inserted: true });
  expect(await save(id, other, conversation, true)).toEqual({ kind: 'saved', inserted: false });
  expect(await linkCount(id)).toBe(2);
});
