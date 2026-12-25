// @vitest-environment node
/**
 * A site serves what was published: a new address carries it over with its addresses updated, and a 404 page changes
 * when someone publishes it, with its files checked as that person — REAL Postgres, the real renderer. Only the publish bucket is faked, as a map of keys to bytes.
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
    buildAssetKey: (hash: string) => `assets/${hash}`,
    buildAssetUrlFromKey: (key: string) => `https://cdn.example.com/${key}`,
    copyObjectToPublishBucket: async (asset: { assetKey: string }) => { bucket.objects.set(asset.assetKey, 'bytes'); },
    copyPublishedArtifact: copy,
    copyPublishedSiteFileArtifact: copy,
  };
});

// The content scan is not under test: it passes every file.
vi.mock('@/lib/content-safety/publish-gate-service', () => ({ gateAssetForPublish: async () => ({ promote: true }) }));

import { changePublishSubdomain, publishCanvasPage, regeneratePublishedSiteFiles, renderDomainNotFoundOverride, republishDriveCanonical } from '../publish-page';
import { mirrorDriveToCustomHost } from '../custom-domain-mirror';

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

describe('a custom 404 page', () => {
  let notFound: string;
  const served = (prefix = w.from) => bucket.objects.get(`published/${prefix}/404.html`);
  const write = (content: string) => db.update(pages).set({ content }).where(eq(pages.id, notFound));

  beforeEach(async () => {
    if (!dbAvailable) return;
    notFound = (await factories.createPage(w.drive, {
      title: 'Lost', type: 'CANVAS', content: `<p>Chosen 404</p><a href="/dashboard/${w.drive}/${w.about}">About</a>`,
    })).id;
    await db.update(drives).set({ notFoundPageId: notFound }).where(eq(drives.id, w.drive));
    await regeneratePublishedSiteFiles(w.drive, { pageId: notFound, actor: credentialActor(w.owner, null) });
  });

  it('keeps what was chosen when another page is published, and changes when it is published itself', async () => {
    expect(served()).toContain('Chosen 404');
    await write('<p>Edited 404</p>');
    const actor = credentialActor(w.owner, null);

    await publishCanvasPage({ pageId: w.about, driveId: w.drive, actor, path: 'about' });
    await regeneratePublishedSiteFiles(w.drive);
    expect(served()).toContain('Chosen 404');

    await publishCanvasPage({ pageId: notFound, driveId: w.drive, actor });
    expect(served()).toContain('Edited 404');
  });

  it('moves to a new subdomain as it was, links included', async () => {
    await write('<p>Edited 404</p>');
    await changePublishSubdomain(w.drive, w.to);

    expect(served(w.to)).toContain('Chosen 404');
    expect(served(w.to)).toContain(`href="https://${w.to}.pagespace.site/about"`);
  });

  it('gives way to the generic page while it is in the trash', async () => {
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, notFound));
    await regeneratePublishedSiteFiles(w.drive);

    expect(served()).not.toContain('Chosen 404');
    expect(served()).toContain('Page not found');
  });

  it('includes the files the person publishing it can open', async () => {
    const member = (await factories.createUser()).id;
    created.userIds.push(member);
    await factories.createDriveMember(w.drive, member, { role: 'MEMBER', acceptedAt: new Date() });
    const [closedHash, openHash] = ['a'.repeat(64), 'b'.repeat(64)];
    const file = { type: 'FILE' as const, mimeType: 'image/png' };
    const closed = (await factories.createPage(w.drive, { ...file, title: 'Closed', isPrivate: true, contentHash: closedHash })).id;
    const open = (await factories.createPage(w.drive, { ...file, title: 'Open', contentHash: openHash })).id;
    await write(`<img src="/api/files/${closed}/view"><img src="/api/files/${open}/view">`);

    await publishCanvasPage({ pageId: notFound, driveId: w.drive, actor: credentialActor(member, null) });
    expect(served()).toContain(`assets/${openHash}`);
    expect(served()).not.toContain(closedHash);
    expect(bucket.objects.has(`assets/${closedHash}`)).toBe(false);
  });

  it('works the same for a domain with its own', async () => {
    const hostname = `${createId()}.example.com`;
    await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active', publishNotFoundPageId: notFound });
    await write('<p>Domain 404</p>');
    await mirrorDriveToCustomHost(w.drive, hostname, (params) =>
      renderDomainNotFoundOverride(params, { pageId: notFound, actor: credentialActor(w.owner, null) }));
    expect(served(hostname)).toContain('Domain 404');

    await write('<p>Edited 404</p>');
    await mirrorDriveToCustomHost(w.drive, hostname, renderDomainNotFoundOverride);
    await regeneratePublishedSiteFiles(w.drive);
    await changePublishSubdomain(w.drive, w.to);
    expect(served(hostname)).toContain('Domain 404');
  });
});
