/**
 * What signing in does to a profile that is still text in the legacy columns, against real Postgres: nothing, and the
 * assistant still reads it.
 *
 * Requires DATABASE_URL → a migrated Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { factories } from '@pagespace/db/test/factories';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { ensureTestDb } from '@/test/ensure-test-db';
import { getUserPersonalization } from '../personalization-utils';

const userIds: string[] = [];
const ALL = { bio: 'I run a bakery.', writingStyle: 'Short sentences.', rules: 'Never use em dashes.' };

const profileOf = async (userId: string) =>
  (await db.select().from(userPersonalization).where(eq(userPersonalization.userId, userId)))[0];

async function signIn(profile?: Partial<Record<keyof typeof ALL, string>>): Promise<string> {
  const { id } = await factories.createUser();
  userIds.push(id);
  await factories.createDrive(id, { kind: 'HOME', name: 'Home', slug: 'home' });
  if (profile) await db.insert(userPersonalization).values({ userId: id, ...profile });
  await provisionHomeDriveIfNeeded(id);
  return id;
}

beforeAll(ensureTestDb);
afterAll(async () => {
  if (userIds.length === 0) return;
  await db.delete(drives).where(inArray(drives.ownerId, userIds));
  await db.delete(users).where(inArray(users.id, userIds));
});

describe('signing in with a Home that has no memory pages (Postgres)', () => {
  it.each([
    ['all three texts', ALL],
    ['only a bio', { bio: ALL.bio }],
    ['only a writing style', { writingStyle: ALL.writingStyle }],
    ['only rules', { rules: ALL.rules }],
  ])('should leave a profile with %s in the old columns as it is, and still read it', async (_label, texts) => {
    const userId = await signIn(texts);

    expect(await profileOf(userId)).toMatchObject({
      bio: null, writingStyle: null, rules: null, ...texts,
      memoryFolderId: null, bioPageId: null, writingStylePageId: null, rulesPageId: null,
    });
    expect(await getUserPersonalization(credentialActor(userId, null))).toMatchObject(texts);
  });

  it.each([
    ['no profile at all', undefined],
    ['only blank texts', { bio: '', rules: ' \n' }],
  ])('should give the pages to someone with %s', async (_label, texts) => {
    const profile = await profileOf(await signIn(texts));
    expect([profile.memoryFolderId, profile.bioPageId, profile.writingStylePageId, profile.rulesPageId]).not.toContain(null);
  });
});
