/**
 * Signing in with a Home that has no memory pages, as one that came with an import, against real Postgres.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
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
});
