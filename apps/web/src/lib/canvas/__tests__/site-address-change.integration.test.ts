// @vitest-environment node
/**
 * Changing a site's address carries over what was published, with its addresses updated: the page's text is not read
 * again — REAL Postgres, the real renderer. Only the publish bucket is faked, as a map of keys to bytes.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const bucket = vi.hoisted(() => ({ objects: new Map<string, string>(), afterRead: null as null | (() => Promise<void>) }));

vi.mock('../published-storage', () => {
  const keyOf = (prefix: string, path: string) => (path ? `published/${prefix}/${path}/index.html` : `published/${prefix}/index.html`);
  const copy = async (from: string, to: string) => {
    const body = bucket.objects.get(from);
    if (body === undefined) throw new Error(`no object ${from}`);
    bucket.objects.set(to, body);
  };
  return {
    isPublishConfigured: () => true,
    getPublishAssetBaseUrl: () => 'https://cdn.example.com',
    getPublicAssetHost: () => 'cdn.example.com',
    buildPublishedKey: keyOf,
    buildSiteFileKey: (prefix: string, file: string) => `published/${prefix}/${file}`,
    putPublishedArtifact: async (p: { subdomain: string; path: string; html: string }) => {
      bucket.objects.set(keyOf(p.subdomain, p.path), p.html);
    },
    putPublishedSiteFile: async (p: { prefix: string; file: string; body: string }) => {
      bucket.objects.set(`published/${p.prefix}/${p.file}`, p.body);
    },
    readPublishedArtifact: async (key: string) => {
      const body = bucket.objects.get(key);
      if (body === undefined) throw new Error(`no object ${key}`);
      await bucket.afterRead?.();
      return body;
    },
    publishedArtifactExists: async (key: string) => bucket.objects.has(key),
    deletePublishedArtifact: async (key: string) => { bucket.objects.delete(key); },
    copyPublishedArtifact: copy,
    copyPublishedSiteFileArtifact: copy,
  };
});

import { changePublishSubdomain, publishCanvasPage, republishDriveCanonical } from '../publish-page';

let dbAvailable = false;
const created = { userIds: [] as string[], driveIds: [] as string[] };
let w: { owner: string; drive: string; from: string; to: string; home: string; about: string };

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('site-address-change.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  bucket.objects.clear();
  bucket.afterRead = null;
  const owner = (await factories.createUser()).id;
  created.userIds.push(owner);
  const tag = createId().slice(0, 10);
  const [from, to] = [`from-${tag}`, `to-${tag}`];
  const drive = (await factories.createDrive(owner, { publishSubdomain: from })).id;
  created.driveIds.push(drive);
  const about = (await factories.createPage(drive, { title: 'About', type: 'CANVAS', content: '<p>Published about</p>' })).id;
  const home = (await factories.createPage(drive, {
    title: 'Home', type: 'CANVAS', content: `<p>Published home</p><a href="/dashboard/${drive}/${about}">About</a>`,
  })).id;
  await db.update(drives).set({ homePageId: home }).where(eq(drives.id, drive));
  const actor = credentialActor(owner, null);
  await publishCanvasPage({ pageId: about, driveId: drive, actor });
  await publishCanvasPage({ pageId: home, driveId: drive, actor });
  await db.update(pages).set({ content: '<p>Draft</p>', title: 'Draft title' }).where(inArray(pages.id, [home, about]));
  w = { owner, drive, from, to, home, about };
});

afterEach(async () => {
  if (created.driveIds.length) await db.delete(drives).where(inArray(drives.id, created.driveIds.splice(0)));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
});

const at = (prefix: string, path = '') => bucket.objects.get(path ? `published/${prefix}/${path}/index.html` : `published/${prefix}/index.html`);
const row = async (pageId: string) => (await db.select().from(publishedPages).where(eq(publishedPages.pageId, pageId)))[0];

describe('a new subdomain', () => {
  it('serves what was published, at the new address', async () => {
    const before = await row(w.about);
    await changePublishSubdomain(w.drive, w.to);

    for (const html of [at(w.to), at(w.to, 'home')]) {
      expect(html).toContain('Published home');
      expect(html).toContain(`<link rel="canonical" href="https://${w.to}.pagespace.site/">`);
      expect(html).toContain(`<meta property="og:url" content="https://${w.to}.pagespace.site/">`);
      expect(html).toContain(`href="https://${w.to}.pagespace.site/about"`);
    }
    expect(at(w.to, 'about')).toContain('Published about');
    expect(at(w.to, 'about')).toContain(`"url":"https://${w.to}.pagespace.site/about"`);
    expect(at(w.to, 'about')).toContain(`"url":"https://${w.to}.pagespace.site"`);
    for (const [key, body] of bucket.objects) {
      if (!key.startsWith(`published/${w.to}/`)) continue;
      expect(body).not.toContain('Draft');
      expect(body).not.toContain(w.from);
    }
    expect(at(w.from, 'about')).toBeUndefined();

    const after = await row(w.about);
    expect(after.artifactKey).toBe(`published/${w.to}/about/index.html`);
    // Still the publish it was, so an edit made since still shows as not yet published.
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(after.publishedBy).toBe(before.publishedBy);
  });

  it('does not put back a page that is unpublished meanwhile', async () => {
    bucket.afterRead = async () => {
      bucket.afterRead = null;
      await db.delete(publishedPages).where(inArray(publishedPages.pageId, [w.home, w.about]));
    };
    await changePublishSubdomain(w.drive, w.to);

    expect([...bucket.objects].filter(([key, body]) => key.startsWith(`published/${w.to}/`) && /Published (home|about)/.test(body))).toEqual([]);
  });
});

describe('a new main domain', () => {
  it('counts only the pages it could update', async () => {
    bucket.objects.delete(`published/${w.from}/about/index.html`);
    expect(await republishDriveCanonical(w.drive)).toBe(1);
  });

  it('keeps the published text and points the page at the new domain', async () => {
    const hostname = `${createId()}.example.com`;
    await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active', isPrimary: true });
    expect(await republishDriveCanonical(w.drive)).toBe(2);

    for (const prefix of [w.from, hostname]) {
      expect(at(prefix, 'about')).toContain('Published about');
      expect(at(prefix, 'about')).toContain(`<link rel="canonical" href="https://${hostname}/about">`);
      expect(at(prefix)).toContain(`<link rel="canonical" href="https://${hostname}/">`);
      expect(at(prefix)).not.toContain('Draft');
    }
  });
});
