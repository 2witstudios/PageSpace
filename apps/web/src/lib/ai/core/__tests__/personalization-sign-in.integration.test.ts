/**
 * Profile text still in the legacy columns moves into the memory pages, against real Postgres, and the assistant reads
 * the same text before and after: at sign-in, when a first Home is made, and when the personalization settings open.
 *
 * Requires DATABASE_URL → a migrated Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { GET } from '@/app/api/settings/personalization/route';
import { ensureTestDb } from '@/test/ensure-test-db';
import { getUserPersonalization } from '../personalization-utils';

type Texts = Partial<Record<'bio' | 'writingStyle' | 'rules', string>>;

const userIds: string[] = [];
const ALL = { bio: 'I run a bakery.', writingStyle: 'Short sentences.', rules: 'Never use em dashes.' };

const profileOf = async (userId: string) =>
  (await db.select().from(userPersonalization).where(eq(userPersonalization.userId, userId)))[0];
const pageOf = async (pageId: string) => (await db.select().from(pages).where(eq(pages.id, pageId)))[0];
const readBy = (userId: string) => getUserPersonalization(credentialActor(userId, null));

async function openSettings(userId: string) {
  const token = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 60_000, authentication: null });
  const response = await GET(new Request('http://localhost/api/settings/personalization', { headers: { authorization: `Bearer ${token}` } }));
  expect(response.status).toBe(200);
  return (await response.json()).personalization.pages as { field: string; preview: string; href: string | null }[];
}

/** Someone with `texts` in the old columns, and a Home, or only a drive of another kind. */
async function person(texts: Texts | undefined, home = true): Promise<string> {
  const { id } = await factories.createUser();
  userIds.push(id);
  await factories.createDrive(id, home ? { kind: 'HOME', name: 'Home', slug: 'home' } : {});
  if (texts) await db.insert(userPersonalization).values({ userId: id, ...texts });
  return id;
}

const PATHS: [string, boolean, (userId: string) => Promise<unknown>][] = [
  ['signing in with a Home', true, provisionHomeDriveIfNeeded],
  ['a first Home for an existing person', false, provisionHomeDriveIfNeeded],
  ['opening the settings', true, openSettings],
];

beforeAll(ensureTestDb);
afterAll(async () => {
  if (userIds.length === 0) return;
  await db.delete(drives).where(inArray(drives.ownerId, userIds));
  await db.delete(users).where(inArray(users.id, userIds));
});

describe.each(PATHS)('old profile text, by %s (Postgres)', (_path, home, run) => {
  it.each<[string, Texts]>([
    ['all three texts', ALL],
    ['only a bio', { bio: ALL.bio }],
    ['only a writing style', { writingStyle: ALL.writingStyle }],
    ['only rules', { rules: ALL.rules }],
  ])('should move %s into the pages and still be read', async (_label, texts) => {
    const userId = await person(texts, home);
    const before = await readBy(userId);
    expect(before).toMatchObject(texts);

    await run(userId);

    expect(await readBy(userId)).toEqual(before);
    const profile = await profileOf(userId);
    expect(profile).toMatchObject({ bio: null, writingStyle: null, rules: null });
    expect([profile.memoryFolderId, profile.bioPageId, profile.writingStylePageId, profile.rulesPageId]).not.toContain(null);
  });

  it('should give empty pages to someone without a profile', async () => {
    const userId = await person(undefined, home);
    await run(userId);
    const profile = await profileOf(userId);
    expect([profile.memoryFolderId, profile.bioPageId, profile.writingStylePageId, profile.rulesPageId]).not.toContain(null);
  });
});

describe('old profile text beside pages that exist (Postgres)', () => {
  async function withPages(): Promise<{ userId: string; bioPageId: string }> {
    const userId = await person(undefined);
    await provisionHomeDriveIfNeeded(userId);
    await db.update(userPersonalization).set(ALL).where(eq(userPersonalization.userId, userId));
    return { userId, bioPageId: (await profileOf(userId)).bioPageId as string };
  }

  it('should fill empty pages that were made without it', async () => {
    const { userId } = await withPages();
    expect(await readBy(userId)).toBeNull();
    expect((await openSettings(userId)).map((page) => page.preview)).toEqual([ALL.bio, ALL.writingStyle, ALL.rules]);
    expect(await readBy(userId)).toMatchObject(ALL);
  });

  it('should not touch a page that has content, and keep that field\'s old text', async () => {
    const { userId, bioPageId } = await withPages();
    await db.update(pages).set({ content: 'My own words.', revision: 1, contentRevision: 1 }).where(eq(pages.id, bioPageId));

    await provisionHomeDriveIfNeeded(userId);
    await provisionHomeDriveIfNeeded(userId);

    expect(await readBy(userId)).toMatchObject({ ...ALL, bio: 'My own words.' });
    expect(await profileOf(userId)).toMatchObject({ bio: ALL.bio, writingStyle: null, rules: null });
  });

  it('should drop the kept text once the person empties the page', async () => {
    const { userId, bioPageId } = await withPages();
    await db.update(pages).set({ content: 'My own words.', revision: 1, contentRevision: 1 }).where(eq(pages.id, bioPageId));
    await provisionHomeDriveIfNeeded(userId);
    expect((await profileOf(userId)).bio).toBe(ALL.bio);

    await db.update(pages).set({ content: '', revision: 2, contentRevision: 2 }).where(eq(pages.id, bioPageId));
    await provisionHomeDriveIfNeeded(userId);

    expect((await readBy(userId))?.bio).toBeUndefined();
    expect((await profileOf(userId)).bio).toBeNull();
  });

  it.each([
    ['emptied', { content: '', revision: 2, contentRevision: 2 }],
    ['emptied but for blank lines', { content: ' \n\n', revision: 2, contentRevision: 1 }],
  ])('should leave a page as it is that was %s, and drop the old text', async (_label, page) => {
    const { userId, bioPageId } = await withPages();
    await db.update(pages).set(page).where(eq(pages.id, bioPageId));

    await provisionHomeDriveIfNeeded(userId);

    expect((await profileOf(userId)).bio).toBeNull();
    expect(await pageOf(bioPageId)).toMatchObject(page);
  });

  it.each([
    ['renamed', { content: '', title: 'Me', revision: 1 }],
    ['put in another format', { content: '', contentMode: 'html' as const, revision: 1, contentRevision: 1 }],
  ])('should change nothing for an empty page that was only %s, by one read', async (_label, page) => {
    const { userId, bioPageId } = await withPages();
    await db.update(pages).set(page).where(eq(pages.id, bioPageId));
    await provisionHomeDriveIfNeeded(userId);
    const settled = await profileOf(userId);
    expect(settled.bio).toBe(ALL.bio);
    expect(await pageOf(bioPageId)).toMatchObject(page);

    await provisionHomeDriveIfNeeded(userId);

    // Provisioning writes the profile row, so an unmoved `updatedAt` means it did not run again.
    expect(await profileOf(userId)).toEqual(settled);
  });
});
