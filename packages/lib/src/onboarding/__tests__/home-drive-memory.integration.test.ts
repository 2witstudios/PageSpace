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
import { ensureMemoryPages } from '../../memory/memory-pages';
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
  await db.delete(drives).where(inArray(drives.ownerId, userIds));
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
    expect(profile).toMatchObject({ bio: 'Written meanwhile.', memoryFolderId: null, bioPageId: null });
    expect(await db.select().from(pages).where(eq(pages.driveId, home.id))).toHaveLength(0);
  });
});
