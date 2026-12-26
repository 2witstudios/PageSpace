/**
 * Signing in with a Home that has no memory pages, as one that came with an import, against real Postgres.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { ensureMemoryPages, moveProfileToMemoryPages } from '../../memory/memory-pages';
import { provisionHomeDriveIfNeeded } from '../home-drive';

const userIds: string[] = [];

beforeAll(async () => {
  try {
    await db.select().from(users).limit(1);
  } catch (error) {
    requireDb('home-drive-memory.integration.test.ts', error);
  }
});

afterAll(async () => {
  if (userIds.length === 0) return;
  await deleteDrives(inArray(drives.ownerId, userIds));
  await db.delete(users).where(inArray(users.id, userIds));
});

describe('memory pages at sign-in (Postgres)', () => {
  it('should create them once in a Home that has none, and leave them alone after', async () => {
    const user = await factories.createUser();
    userIds.push(user.id);
    const home = await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
    const pointers = async () => (await db.select().from(userPersonalization).where(eq(userPersonalization.userId, user.id)))[0];
    const memoryPages = () => db.select({ title: pages.title }).from(pages).where(and(eq(pages.driveId, home.id), eq(pages.type, 'DOCUMENT')));

    expect(await provisionHomeDriveIfNeeded(user.id)).toEqual({ driveId: home.id, created: false });
    const first = await pointers();
    expect([first.memoryFolderId, first.bioPageId, first.writingStylePageId, first.rulesPageId]).not.toContain(null);
    expect(await memoryPages()).toHaveLength(3);

    await provisionHomeDriveIfNeeded(user.id);
    expect(await pointers()).toEqual(first);
    expect(await memoryPages()).toHaveLength(3);
  });

  it('should decide on the profile as it is once it holds the lock, not as it was before', async () => {
    const user = await factories.createUser();
    userIds.push(user.id);
    const home = await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
    let ensured: Promise<void> | undefined;

    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM ${users} WHERE ${users.id} = ${user.id} FOR UPDATE`);
      const [{ pid }] = (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)).rows as { pid: number }[];
      ensured = ensureMemoryPages(user.id, home.id);
      // It has read "no profile" and now waits for this transaction.
      await vi.waitFor(async () => {
        const { rows } = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`);
        expect(rows).toHaveLength(1);
      }, { timeout: 10_000 });
      await tx.insert(userPersonalization).values({ userId: user.id, bio: 'Written meanwhile.' });
    });
    await ensured;

    const [profile] = await db.select().from(userPersonalization).where(eq(userPersonalization.userId, user.id));
    expect(profile.bio).toBeNull();
    const [about] = await db.select({ content: pages.content }).from(pages).where(eq(pages.id, profile.bioPageId as string));
    expect(about.content).toBe('Written meanwhile.');
  });

  it('should copy the old text once when two run at once', async () => {
    const { userId, homeId } = await withOldText();
    await Promise.all([1, 2, 3].map(() => ensureMemoryPages(userId, homeId)));

    const [profile] = await db.select().from(userPersonalization).where(eq(userPersonalization.userId, userId));
    expect(profile).toMatchObject({ bio: null, writingStyle: null, rules: null });
    const documents = await db.select({ content: pages.content }).from(pages).where(and(eq(pages.driveId, homeId), eq(pages.type, 'DOCUMENT')));
    expect(documents.map((page) => page.content).sort()).toEqual(['Old bio', 'Old rules', 'Old style']);
  });

  it('should make one page for text it sets aside when two run at once, and none when it fails', async () => {
    const { userId, homeId } = await withOldText();
    await ensureMemoryPages(userId, homeId);
    await db.update(pages).set({ content: 'Mine', revision: 1, contentRevision: 1 }).where(and(eq(pages.driveId, homeId), eq(pages.type, 'DOCUMENT')));
    await db.update(userPersonalization).set({ bio: 'Old bio', rules: 'Old rules' }).where(eq(userPersonalization.userId, userId));
    const state = async () => ({
      profile: await db.select().from(userPersonalization).where(eq(userPersonalization.userId, userId)),
      pages: await db.select().from(pages).where(eq(pages.driveId, homeId)).orderBy(pages.id),
    });
    const before = await state();

    await expect(db.transaction(async (tx) => {
      expect((await moveProfileToMemoryPages(userId, homeId, tx)).setAside).toEqual(['bio', 'rules']);
      throw new Error('on the way');
    })).rejects.toThrow('on the way');
    expect(await state()).toEqual(before);

    await Promise.all([1, 2, 3].map(() => ensureMemoryPages(userId, homeId)));
    const after = await state();
    expect(after.profile[0]).toMatchObject({ bio: null, rules: null });
    expect(after.pages).toHaveLength(before.pages.length + 1);
  });

  it('should leave the old text and no pages when it fails on the way', async () => {
    const { userId, homeId } = await withOldText();
    const before = await db.select().from(userPersonalization).where(eq(userPersonalization.userId, userId));

    await expect(db.transaction(async (tx) => {
      const { copied } = await moveProfileToMemoryPages(userId, homeId, tx);
      expect(copied).toEqual(['bio', 'writingStyle', 'rules']);
      throw new Error('on the way');
    })).rejects.toThrow('on the way');

    expect(await db.select().from(userPersonalization).where(eq(userPersonalization.userId, userId))).toEqual(before);
    expect(await db.select().from(pages).where(eq(pages.driveId, homeId))).toEqual([]);
  });
});

async function withOldText(): Promise<{ userId: string; homeId: string }> {
  const user = await factories.createUser();
  userIds.push(user.id);
  const home = await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
  await db.insert(userPersonalization).values({ userId: user.id, bio: 'Old bio', writingStyle: 'Old style', rules: 'Old rules' });
  return { userId: user.id, homeId: home.id };
}
