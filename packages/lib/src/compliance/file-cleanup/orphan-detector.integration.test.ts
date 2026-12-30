/**
 * What counts as a use of a file, and removing the ones without any, against a
 * real Postgres: the queries are raw SQL, so only the database can say whether
 * they run at all and whom they spare.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { channelMessageAttachments, channelMessages } from '@pagespace/db/schema/chat';
import { contentCases, type ContentCaseStatus } from '@pagespace/db/schema/content-safety';
import { directMessageAttachments, directMessages, dmConversations } from '@pagespace/db/schema/social';
import { fileConversations, filePages, files, pendingUploads } from '@pagespace/db/schema/storage';
import { driveBackupFiles, driveBackups } from '@pagespace/db/schema/versioning';
import { factories } from '@pagespace/db/test/factories';
import { holdContent, recordPublishing } from '../../services/multipart-uploads';
import { findOrphanedFileRecords, isFileOrphaned, removeOrphanedFile, removeUnusedContent } from './orphan-detector';

type Database = Parameters<typeof findOrphanedFileRecords>[0];
const database = db as unknown as Database;
const newHash = () => (createId() + createId() + createId()).replace(/[^a-f0-9]/g, '0').slice(0, 64).padEnd(64, 'a');

let userIds: string[];
let userId: string;
let driveId: string;
let made: string[];

beforeEach(async () => {
  userId = (await factories.createUser()).id;
  userIds = [userId];
  driveId = (await factories.createDrive(userId)).id;
  made = [];
});
afterEach(async () => {
  await db.delete(contentCases).where(inArray(contentCases.targetId, made));
  await db.delete(files).where(inArray(files.id, made));
  await db.delete(users).where(inArray(users.id, userIds));
});

async function file(over: Partial<typeof files.$inferInsert> = {}): Promise<string> {
  const id = over.id ?? newHash();
  made.push(id);
  await db.insert(files).values({ id, driveId, createdBy: userId, sizeBytes: 100, storagePath: id, ...over });
  return id;
}
const exists = async (id: string) => (await db.select({ id: files.id }).from(files).where(eq(files.id, id))).length > 0;
const found = async (ids: string[]) => (await findOrphanedFileRecords(database, ids)).map((orphan) => orphan.id).sort();
const remove = (id: string, removeBytes: (() => Promise<boolean>) | null = async () => true) =>
  removeOrphanedFile(database, { id, contentHash: id }, removeBytes);

describe('finding files nothing uses', () => {
  it('looks only at the files asked about: none, one or several', async () => {
    const [a, b, c] = [await file(), await file(), await file()];

    expect(await found([])).toEqual([]);
    expect(await found([a])).toEqual([a]);
    expect(await found([a, b])).toEqual([a, b].sort());
    expect((await findOrphanedFileRecords(database)).map((orphan) => orphan.id)).toEqual(expect.arrayContaining([a, b, c]));
  });
});

describe('removing a file', () => {
  it('removes the bytes and the record of a file nothing uses, once', async () => {
    const id = await file();
    const removeBytes = vi.fn(async () => true);

    expect(await remove(id, removeBytes)).toBe(true);
    expect(await exists(id)).toBe(false);
    expect(await remove(id, removeBytes)).toBe(false);
    expect(removeBytes).toHaveBeenCalledTimes(1);
  });

  it('two runs at once remove a file once', async () => {
    const id = await file();
    const removeBytes = vi.fn(async () => true);

    expect((await Promise.all([remove(id, removeBytes), remove(id, removeBytes)])).sort()).toEqual([false, true]);
    expect(removeBytes).toHaveBeenCalledTimes(1);
  });

  it('removes a record that has no bytes to remove', async () => {
    const id = await file({ storagePath: null });

    expect(await removeOrphanedFile(database, { id, contentHash: null }, null)).toBe(true);
    expect(await exists(id)).toBe(false);
  });

  it.each([
    ['could not confirm it', async () => false],
    ['failed', async () => { throw new Error('storage is down'); }],
  ])('keeps the record when removing the bytes %s, and the next run finishes', async (_name, removeBytes) => {
    const id = await file();

    await remove(id, removeBytes).catch(() => undefined);

    expect(await exists(id)).toBe(true);
    expect(await found([id])).toEqual([id]);
    expect(await remove(id)).toBe(true);
  });

  it('keeps the record when what goes with it fails', async () => {
    const id = await file();

    await expect(removeOrphanedFile(database, { id, contentHash: id }, async () => true, async () => { throw new Error('no'); })).rejects.toThrow('no');

    expect(await exists(id)).toBe(true);
    expect(await remove(id)).toBe(true);
  });

  it('waits for an upload of the same bytes that is being stored, and spares them', async () => {
    const id = await file();
    const jobId = createId();
    await recordPublishing({ id: jobId, userId, fileSize: 100, contentHash: id });
    const removeBytes = vi.fn(async () => true);

    expect(await remove(id, removeBytes)).toBe(false);
    expect(removeBytes).not.toHaveBeenCalled();

    await db.delete(pendingUploads).where(eq(pendingUploads.id, jobId));
    expect(await remove(id, removeBytes)).toBe(true);
  });

  it('holds back an upload of the same bytes until the file is gone, so the upload stores them again', async () => {
    const id = await file();
    const order: string[] = [];
    let publishing: Promise<void> | undefined;

    await remove(id, async () => {
      publishing = recordPublishing({ id: createId(), userId, fileSize: 100, contentHash: id }).then(() => { order.push('upload goes on'); });
      await new Promise((resolve) => setTimeout(resolve, 200));
      order.push('bytes removed');
      return true;
    });
    await publishing;

    expect(order).toEqual(['bytes removed', 'upload goes on']);
  });

  it('sees a use that was committed while it waited for the record', async () => {
    const id = await file();
    const page = await factories.createPage(driveId);
    const removeBytes = vi.fn(async () => true);
    let removing: Promise<boolean> | undefined;

    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM files WHERE id = ${id} FOR UPDATE`);
      removing = remove(id, removeBytes);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.insert(filePages).values({ fileId: id, pageId: page.id });
    });

    expect(await removing).toBe(false);
    expect(removeBytes).not.toHaveBeenCalled();
    expect(await exists(id)).toBe(true);
  });
});

describe('a file that something uses', () => {
  const inChannel = async (id: string, isActive: boolean) => {
    const channel = await factories.createPage(driveId, { type: 'CHANNEL' });
    return (await db.insert(channelMessages).values({ content: 'x', pageId: channel.id, userId, isActive, fileId: id }).returning())[0];
  };
  const conversation = async () => {
    const other = (await factories.createUser()).id;
    userIds.push(other);
    const [participant1Id, participant2Id] = [userId, other].sort();
    return (await db.insert(dmConversations).values({ participant1Id, participant2Id }).returning())[0].id;
  };
  const inDm = async (id: string | null) =>
    (await db.insert(directMessages).values({ conversationId: await conversation(), senderId: userId, content: 'x', fileId: id }).returning())[0];
  const backup = async () => (await db.insert(driveBackups).values({ driveId, createdBy: userId }).returning())[0].id;
  const openCase = (status: ContentCaseStatus) => async (id: string) => {
    await db.insert(contentCases).values({ targetType: 'content_hash', targetId: id, contentHash: id, status });
  };

  const uses: Array<[string, (id: string) => Promise<unknown>]> = [
    ['a page', async (id) => db.insert(filePages).values({ fileId: id, pageId: (await factories.createPage(driveId)).id })],
    ['a page in the trash', async (id) => db.insert(filePages).values({ fileId: id, pageId: (await factories.createPage(driveId, { isTrashed: true })).id })],
    ['a page, by its path alone', (id) => factories.createPage(driveId, { filePath: id })],
    ['a page, by its hash alone', (id) => factories.createPage(driveId, { contentHash: id })],
    ['a channel message', (id) => inChannel(id, true)],
    ['an attachment of a channel message', async (id) => db.insert(channelMessageAttachments).values({ messageId: (await inChannel(await file(), true)).id, fileId: id, position: 0 })],
    ['a direct message', inDm],
    ['an attachment of a direct message', async (id) => db.insert(directMessageAttachments).values({ messageId: (await inDm(null)).id, fileId: id, position: 0 })],
    ['a conversation it was uploaded to', async (id) => db.insert(fileConversations).values({ fileId: id, conversationId: await conversation() })],
    ['a backup', async (id) => db.insert(driveBackupFiles).values({ backupId: await backup(), fileId: id, storagePath: id })],
    ['a backup, by its path alone', async (id) => db.insert(driveBackupFiles).values({ backupId: await backup(), fileId: createId(), storagePath: id })],
    ['a reported case', openCase('reported')],
    ['an open case', openCase('open')],
    ['a case waiting for evidence storage', openCase('awaiting_evidence')],
  ];

  it.each(uses)('is spared: %s', async (_name, use) => {
    const id = await file();
    const unused = await file();
    await use(id);
    const removeBytes = vi.fn(async () => true);

    expect(await found([id, unused])).toEqual([unused]);
    expect(await isFileOrphaned(database, id)).toBe(false);
    expect(await remove(id, removeBytes)).toBe(false);
    expect(removeBytes).not.toHaveBeenCalled();
    expect(await exists(id)).toBe(true);
  });

  it('is spared for a copied page that has only the hash as its path, though the file has the older storage path', async () => {
    const id = newHash();
    await file({ id, storagePath: `files/${id}/original` });
    await factories.createPage(driveId, { filePath: id });

    expect(await found([id])).toEqual([]);
    expect(await remove(id)).toBe(false);
  });

  it('is spared when a case names the bytes and the file has the older storage path', async () => {
    const hash = newHash();
    const id = await file({ id: createId(), storagePath: `files/${hash}/original` });
    made.push(hash);
    await openCase('open')(hash);

    expect(await found([id])).toEqual([]);
  });

  it.each(['actioned', 'dismissed'] as const)('is not spared for a case that is over: %s', async (status) => {
    const id = await file();
    await openCase(status)(id);

    expect(await remove(id)).toBe(true);
  });
});

describe('removing bytes that never got a record', () => {
  const hash = () => { const id = newHash(); made.push(id); return id; };

  it('removes them when nothing refers to them, and says when it could not', async () => {
    const removeBytes = vi.fn(async () => undefined);
    expect(await removeUnusedContent(database, hash(), removeBytes)).toBe(true);
    expect(removeBytes).toHaveBeenCalledTimes(1);
    await expect(removeUnusedContent(database, hash(), async () => { throw new Error('storage is down'); })).rejects.toThrow('storage is down');
  });

  const backup = async () => (await db.insert(driveBackups).values({ driveId, createdBy: userId }).returning())[0].id;
  it.each<[string, (id: string) => Promise<unknown>]>([
    ['a record', async (id) => db.insert(files).values({ id, driveId, createdBy: userId, sizeBytes: 1, storagePath: id })],
    ['a record under another ID', async (id) => file({ storagePath: `files/${id}/original` })],
    ['a page', async (id) => factories.createPage(driveId, { type: 'FILE', contentHash: id })],
    ['a page, by its path alone', async (id) => factories.createPage(driveId, { type: 'FILE', filePath: id })],
    ['a backup', async (id) => db.insert(driveBackupFiles).values({ backupId: await backup(), fileId: id, storagePath: id })],
    ['an unfinished content case', async (id) => db.insert(contentCases).values({ targetType: 'content_hash', targetId: id, contentHash: id, status: 'open' })],
    ['an upload', async (id) => recordPublishing({ id: createId(), userId, fileSize: 1, contentHash: id })],
    ['the server storing it', async (id) => holdContent({ userId, fileSize: 1, contentHash: id })],
  ])('leaves them for %s', async (_name, use) => {
    const id = hash();
    await use(id);
    const removeBytes = vi.fn();
    expect(await removeUnusedContent(database, id, removeBytes)).toBe(false);
    expect(removeBytes).not.toHaveBeenCalled();
  });

  it('makes whoever stores the same bytes wait until they are gone', async () => {
    const id = hash();
    const order: string[] = [];
    let storing: Promise<unknown> = Promise.resolve();
    await removeUnusedContent(database, id, async () => {
      storing = holdContent({ userId, fileSize: 1, contentHash: id }).then(() => order.push('stored again'));
      await new Promise((resolve) => setTimeout(resolve, 200));
      order.push('removed');
    });
    await storing;
    expect(order).toEqual(['removed', 'stored again']);
  });
});
