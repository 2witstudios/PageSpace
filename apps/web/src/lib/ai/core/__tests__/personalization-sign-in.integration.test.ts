/**
 * Profile text still in the legacy columns moves into the memory pages, against real Postgres, and the assistant reads
 * the same text before and after: at sign-in, when a first Home is made, and when the personalization settings open.
 * Where a page is in use, the text goes into one ordinary page beside it.
 *
 * Requires DATABASE_URL → a migrated Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { pageVersions } from '@pagespace/db/schema/versioning';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { collectUserPages } from '@pagespace/lib/compliance/export/gdpr-export';
import { findProtectedMemoryPages } from '@pagespace/lib/memory/memory-pages';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { GET } from '@/app/api/settings/personalization/route';
import { getCurrentPersonalizationPages } from '@/lib/memory/integration-service';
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
  await deleteDrives(inArray(drives.ownerId, userIds));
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

const WITH_HOME: [string, (userId: string) => Promise<unknown>][] = [
  ['signing in', provisionHomeDriveIfNeeded],
  ['opening the settings', openSettings],
  ['the nightly read', getCurrentPersonalizationPages],
];
const EMPTY_COLUMNS = { bio: null, writingStyle: null, rules: null };

describe('old profile text beside pages that exist (Postgres)', () => {
  async function withPages(texts: Texts = ALL) {
    const userId = await person(undefined);
    await provisionHomeDriveIfNeeded(userId);
    await db.update(userPersonalization).set(texts).where(eq(userPersonalization.userId, userId));
    const bioPageId = (await profileOf(userId)).bioPageId as string;
    return { userId, bioPageId, homeId: (await pageOf(bioPageId)).driveId };
  }
  const earlierIn = (driveId: string) =>
    db.select().from(pages).where(and(eq(pages.driveId, driveId), eq(pages.title, 'Earlier profile text')));

  it('should fill empty pages that were made without it', async () => {
    const { userId, homeId } = await withPages();
    expect(await readBy(userId)).toBeNull();
    expect((await openSettings(userId)).map((page) => page.preview)).toEqual([ALL.bio, ALL.writingStyle, ALL.rules]);
    expect(await readBy(userId)).toMatchObject(ALL);
    expect(await earlierIn(homeId)).toEqual([]);
  });

  describe.each(WITH_HOME)('by %s', (_path, run) => {
    it.each([
      ['has content', { content: 'My own words.', revision: 1, contentRevision: 1 }],
      ['is empty and was renamed', { content: '', title: 'Me', revision: 1 }],
      ['is empty and was put in another format', { content: '', contentMode: 'html' as const, revision: 1, contentRevision: 1 }],
    ])('should set the text aside in one page when its page %s', async (_label, page) => {
      const { userId, bioPageId, homeId } = await withPages();
      await db.update(pages).set(page).where(eq(pages.id, bioPageId));

      await run(userId);

      const profile = await profileOf(userId);
      expect(profile).toMatchObject(EMPTY_COLUMNS);
      expect(await pageOf(bioPageId)).toMatchObject(page);
      const [earlier, ...more] = await earlierIn(homeId);
      expect(more).toEqual([]);
      expect(earlier).toMatchObject({ parentId: profile.memoryFolderId, type: 'DOCUMENT', contentMode: 'markdown' });
      expect(earlier.content).toMatch(/^This is profile text from before your memory pages\..*you can delete this page\.\n/);
      expect(earlier.content).toContain(`## About You\n\n${ALL.bio}`);
      expect(earlier.content).not.toContain(ALL.rules);
      expect((await readBy(userId))?.bio).toBe(page.content || undefined);

      await run(userId);
      expect(await profileOf(userId)).toEqual(profile);
      expect(await earlierIn(homeId)).toEqual([earlier]);
    });
  });

  it('should set the text aside when the format changed twice and no saved version held text', async () => {
    const { userId, bioPageId, homeId } = await withPages();
    await db.update(pages).set({ revision: 2, contentRevision: 2 }).where(eq(pages.id, bioPageId));
    await db.insert(pageVersions).values([1, 2].map((pageRevision) => ({ pageId: bioPageId, driveId: homeId, contentSize: 0, pageRevision })));

    await provisionHomeDriveIfNeeded(userId);

    expect(await profileOf(userId)).toMatchObject(EMPTY_COLUMNS);
    expect((await earlierIn(homeId))[0].content).toContain(ALL.bio);
  });

  it('should put all fields that are set aside into the same page', async () => {
    const { userId, homeId } = await withPages();
    await db.update(pages).set({ content: 'Mine.', revision: 1, contentRevision: 1 }).where(and(eq(pages.driveId, homeId), eq(pages.type, 'DOCUMENT')));

    await provisionHomeDriveIfNeeded(userId);

    const earlier = await earlierIn(homeId);
    expect(earlier).toHaveLength(1);
    expect(earlier[0].content.match(/^## .*$/gm)).toEqual(['## About You', '## Communication', '## Rules']);
  });

  it.each([
    ['was emptied', { content: '', revision: 2, contentRevision: 2 }, 0],
    ['was emptied but for blank lines', { content: ' \n\n', revision: 2, contentRevision: 0 }, 0],
    ['was emptied, as a saved version tells', { content: '', revision: 2, contentRevision: 0 }, 12],
    ['says the same', { content: `${ALL.bio}\n`, revision: 1, contentRevision: 1 }, 0],
  ])('should drop the text when its page %s', async (_label, page, savedSize) => {
    const { userId, bioPageId, homeId } = await withPages();
    await db.update(pages).set(page).where(eq(pages.id, bioPageId));
    if (savedSize) await db.insert(pageVersions).values({ pageId: bioPageId, driveId: homeId, contentSize: savedSize });

    await provisionHomeDriveIfNeeded(userId);

    expect(await profileOf(userId)).toMatchObject(EMPTY_COLUMNS);
    expect(await pageOf(bioPageId)).toMatchObject(page);
    expect(await earlierIn(homeId)).toEqual([]);
  });

  it('should set the text aside, and not fill the new page, when its page was in the trash', async () => {
    const { userId, bioPageId, homeId } = await withPages();
    await db.update(pages).set({ isTrashed: true, trashedAt: new Date() }).where(eq(pages.id, bioPageId));

    await provisionHomeDriveIfNeeded(userId);

    const profile = await profileOf(userId);
    expect(profile).toMatchObject(EMPTY_COLUMNS);
    expect(profile.bioPageId).not.toBe(bioPageId);
    expect((await pageOf(profile.bioPageId as string)).content).toBe('');
    expect((await pageOf(profile.rulesPageId as string)).content).toBe(ALL.rules);
    const [earlier, ...more] = await earlierIn(homeId);
    expect(more).toEqual([]);
    expect(earlier.content.match(/^## .*$/gm)).toEqual(['## About You']);
    expect(earlier.content).toContain(ALL.bio);
  });

  async function withEarlierText() {
    const { userId, bioPageId, homeId } = await withPages({ bio: ALL.bio });
    await db.update(pages).set({ content: 'My own words.', revision: 1, contentRevision: 1 }).where(eq(pages.id, bioPageId));
    await provisionHomeDriveIfNeeded(userId);
    return { userId, bioPageId, homeId, earlier: (await earlierIn(homeId))[0] };
  }

  it('should have it in the data export as a page, and not protect the page', async () => {
    const { userId, bioPageId, earlier } = await withEarlierText();
    const exported = await collectUserPages(db, userId);
    expect(exported.find((page) => page.id === earlier.id)?.content).toContain(ALL.bio);
    expect(await findProtectedMemoryPages([bioPageId, earlier.id])).toEqual(new Set([bioPageId]));
  });

  it.each([
    ['put in the trash', (id: string) => db.update(pages).set({ isTrashed: true, trashedAt: new Date() }).where(eq(pages.id, id))],
    ['deleted for good', (id: string) => db.delete(pages).where(eq(pages.id, id))],
  ])('should not come back at the next sign-in once it was %s', async (_label, remove) => {
    const { userId, bioPageId, homeId, earlier } = await withEarlierText();
    await remove(earlier.id);
    const left = await earlierIn(homeId);

    await provisionHomeDriveIfNeeded(userId);

    expect(await earlierIn(homeId)).toEqual(left);
    expect(await profileOf(userId)).toMatchObject(EMPTY_COLUMNS);
    expect((await pageOf(bioPageId)).content).toBe('My own words.');
  });

  it.each([
    ['Home', (_userId: string, homeId: string) => db.delete(drives).where(eq(drives.id, homeId))],
    ['the account', (userId: string) => db.delete(users).where(eq(users.id, userId))],
  ])('should go with %s', async (_label, remove) => {
    const { userId, homeId, earlier } = await withEarlierText();
    await remove(userId, homeId);
    expect(await pageOf(earlier.id)).toBeUndefined();
  });
});
