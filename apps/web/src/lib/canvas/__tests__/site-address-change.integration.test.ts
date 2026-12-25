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
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { publishedNotFoundFiles, publishedPages } from '@pagespace/db/schema/published-pages';
import { PublishHeldError, parkDriveSites, releaseDriveHold } from '@pagespace/lib/organizations/published-visibility';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const bucket = vi.hoisted(() => {
  const objects = new Map<string, string>();
  return {
    objects,
    afterRead: null as null | (() => Promise<void>),
    failPut: null as null | ((key: string) => boolean),
    failCopy: null as null | ((key: string) => boolean),
    afterPut: null as null | (() => Promise<void>),
    /** The same bucket, as holds move sites within it. */
    store: {
      listKeys: async (prefix: string) => [...objects.keys()].filter((key) => key.startsWith(prefix)),
      listPrefixes: async () => [] as string[],
      exists: async (key: string) => objects.has(key),
      copy: async (from: string, to: string) => { objects.set(to, objects.get(from) ?? ''); },
      remove: async (key: string) => { objects.delete(key); },
    },
  };
});

vi.mock('../published-storage', async () => {
  const { assertPrefixWritable } = await import('@pagespace/lib/organizations/published-visibility');
  const writable = (key: string) => assertPrefixWritable(key.split('/')[1]);
  const keyOf = (prefix: string, path: string) => (path ? `published/${prefix}/${path}/index.html` : `published/${prefix}/index.html`);
  const copy = async (from: string, to: string) => {
    const body = bucket.objects.get(from);
    if (body === undefined) throw new Error(`no object ${from}`);
    if (bucket.failCopy?.(to)) throw new Error('storage is down');
    await writable(to);
    bucket.objects.set(to, body);
  };
  return {
    isPublishConfigured: () => true,
    getPublishAssetBaseUrl: () => 'https://cdn.example.com',
    getPublicAssetHost: () => 'cdn.example.com',
    buildPublishedKey: keyOf,
    buildSiteFileKey: (prefix: string, file: string) => `published/${prefix}/${file}`,
    putPublishedArtifact: async (p: { subdomain: string; path: string; html: string }) => {
      if (bucket.failPut?.(keyOf(p.subdomain, p.path))) throw new Error('storage is down');
      await writable(keyOf(p.subdomain, p.path));
      bucket.objects.set(keyOf(p.subdomain, p.path), p.html);
      const then = bucket.afterPut;
      bucket.afterPut = null;
      await then?.();
    },
    putPublishedSiteFile: async (p: { prefix: string; file: string; body: string }) => {
      await writable(`published/${p.prefix}/${p.file}`);
      bucket.objects.set(`published/${p.prefix}/${p.file}`, p.body);
    },
    readPublishedArtifact: async (key: string) => {
      const body = bucket.objects.get(key);
      if (body === undefined) return null;
      await bucket.afterRead?.();
      return body;
    },
    publishedArtifactExists: async (key: string) => bucket.objects.has(key),
    deletePublishedArtifact: async (key: string) => {
      bucket.objects.delete(key);
      bucket.objects.delete(key.replace('published/', 'suspended/'));
    },
    createPublishedObjectStoreOrEmpty: () => bucket.store,
    buildAssetKey: (hash: string) => `assets/${hash}`,
    buildAssetUrlFromKey: (key: string) => `https://cdn.example.com/${key}`,
    copyObjectToPublishBucket: async (asset: { assetKey: string }) => { bucket.objects.set(asset.assetKey, 'bytes'); },
    copyPublishedArtifact: copy,
    copyPublishedSiteFileArtifact: copy,
  };
});

// The content scan is not under test: it passes every file.
vi.mock('@/lib/content-safety/publish-gate-service', () => ({ gateAssetForPublish: async () => ({ promote: true }) }));

import { changePublishSubdomain, publishCanvasPage, regeneratePublishedSiteFiles, renderDomainNotFoundOverride, republishDriveCanonical, syncPublishedHomeRoot } from '../publish-page';
import { mirrorDriveToCustomHost } from '../custom-domain-mirror';
import { unpublishTrashed } from '../find-still-published';
import { serveRestoredNotFoundPages } from '../restored-not-found-page';
import { unpublishPage } from '../unpublish-page';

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
  bucket.failPut = null;
  bucket.failCopy = null;
  bucket.afterPut = null;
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
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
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
    expect([...bucket.objects.keys()].filter((key) => key.includes(`/${w.from}/`))).toEqual([]);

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

describe('a change that cannot be completed', () => {
  it('moves the other pages when one has no stored file', async () => {
    bucket.objects.delete(`published/${w.from}/about/index.html`);
    // Left by a drive that used the subdomain before.
    bucket.objects.set(`published/${w.to}/about/index.html`, 'Another site');
    await changePublishSubdomain(w.drive, w.to);

    expect(at(w.to, 'home')).toContain('Published home');
    expect(at(w.to, 'about')).toBeUndefined();
    await publishCanvasPage({ pageId: w.about, driveId: w.drive, actor: credentialActor(w.owner, null), path: 'about' });
    expect(at(w.to, 'about')).toContain('Draft');
  });

  it('leaves the site as it was when the storage fails part-way, its domain 404 page included', async () => {
    const hostname = `${createId()}.example.com`;
    const lost = (await factories.createPage(w.drive, { title: 'Lost', type: 'CANVAS', content: `<a href="/dashboard/${w.drive}/${w.about}">About</a>` })).id;
    await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active', publishNotFoundPageId: lost });
    await mirrorDriveToCustomHost(w.drive, hostname, (params) =>
      renderDomainNotFoundOverride(params, { pageId: lost, actor: credentialActor(w.owner, null) }));
    const before = new Map(bucket.objects);
    const rows = [await row(w.home), await row(w.about)];
    let puts = 0;
    bucket.failPut = (key) => key.startsWith(`published/${w.to}/`) && (puts += 1) > 2;

    await expect(changePublishSubdomain(w.drive, w.to)).rejects.toThrow('Failed to migrate');

    expect(puts).toBeGreaterThan(2);
    expect(bucket.objects).toEqual(before);
    expect([await row(w.home), await row(w.about)]).toEqual(rows);
    expect((await db.select().from(drives).where(eq(drives.id, w.drive)))[0].publishSubdomain).toBe(w.from);

    bucket.failPut = null;
    await changePublishSubdomain(w.drive, w.to);
    expect(at(w.to)).toContain('Published home');
    expect(at(w.to, 'about')).toContain('Published about');
    expect(bucket.objects.get(`published/${hostname}/404.html`)).toContain(`https://${w.to}.pagespace.site/about`);
    expect(at(w.from, 'about')).toBeUndefined();
  });
});

describe('an address the drive has left', () => {
  it('keeps what another drive that took it since has there', async () => {
    const other = (await factories.createDrive(w.owner)).id;
    created.driveIds.push(other);
    const page = (await factories.createPage(other, { title: 'About', type: 'CANVAS', content: '<p>Another site</p>' })).id;
    let puts = 0;
    bucket.afterRead = async () => {
      bucket.afterRead = null;
      await db.update(drives).set({ publishSubdomain: w.from }).where(eq(drives.id, other));
      await publishCanvasPage({ pageId: page, driveId: other, actor: credentialActor(w.owner, null), path: 'about' });
      puts += 1;
    };
    // The first page is read once the old address is free, so the other drive publishes there before the cleanup.
    await changePublishSubdomain(w.drive, w.to);

    expect(puts).toBe(1);
    expect(at(w.from, 'about')).toContain('Another site');
    expect(bucket.objects.has(`published/${w.from}/robots.txt`)).toBe(true);
    expect(at(w.to, 'home')).toContain('Published home');
  });
});

describe('a site on hold', () => {
  const hold = () => parkDriveSites({ driveId: w.drive, holder: { driveTrash: true } }, bucket.store);
  const release = () => releaseDriveHold({ driveId: w.drive, holder: { driveTrash: true } }, bucket.store);
  const address = async () => (await db.select().from(drives).where(eq(drives.id, w.drive)))[0].publishSubdomain;

  it('keeps its address and files', async () => {
    await hold();
    const before = new Map(bucket.objects);
    const rows = [await row(w.home), await row(w.about)];
    await expect(changePublishSubdomain(w.drive, w.to)).rejects.toBeInstanceOf(PublishHeldError);

    expect(bucket.objects).toEqual(before);
    expect([await row(w.home), await row(w.about)]).toEqual(rows);
    expect(await address()).toBe(w.from);

    await release();
    await changePublishSubdomain(w.drive, w.to);
    expect(at(w.to, 'about')).toContain('Published about');
  });

  it('stays as it is when the main domain changes', async () => {
    await hold();
    // One page still has a file outside the paused site, so there is something to read.
    const elsewhere = `published/earlier-${w.from}/about/index.html`;
    await db.update(publishedPages).set({ artifactKey: elsewhere }).where(eq(publishedPages.pageId, w.about));
    bucket.objects.set(elsewhere, 'Published about');
    const before = new Map(bucket.objects);
    const rows = [await row(w.home), await row(w.about)];
    const read = vi.fn(async () => undefined);
    bucket.afterRead = read;

    expect(await republishDriveCanonical(w.drive)).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(bucket.objects).toEqual(before);
    expect([await row(w.home), await row(w.about)]).toEqual(rows);
  });

  it('is back at its old address, on hold, when the hold comes during a change', async () => {
    bucket.afterRead = async () => { bucket.afterRead = null; await hold(); };
    await expect(changePublishSubdomain(w.drive, w.to)).rejects.toBeInstanceOf(PublishHeldError);

    expect(await address()).toBe(w.from);
    expect([...bucket.objects.keys()].filter((key) => key.startsWith('published/') || key.includes(`/${w.to}/`))).toEqual([]);
    expect(bucket.objects.get(`suspended/${w.from}/about/index.html`)).toContain('Published about');

    await release();
    expect(at(w.from, 'about')).toContain('Published about');
    expect((await row(w.about)).artifactKey).toBe(`published/${w.from}/about/index.html`);
  });
});

describe('publishing while the address changes', () => {
  it('keeps the newer publish, at the new address', async () => {
    let publish: Promise<unknown> = Promise.resolve();
    bucket.afterRead = async () => {
      bucket.afterRead = null;
      publish = publishCanvasPage({ pageId: w.about, driveId: w.drive, actor: credentialActor(w.owner, null), path: 'about' });
      // Long enough for the publish to finish, if nothing made it wait.
      await new Promise((resolve) => setTimeout(resolve, 500));
    };
    await changePublishSubdomain(w.drive, w.to);
    await publish;

    expect(at(w.to, 'about')).toContain('Draft');
    expect(at(w.to, 'about')).toContain(`<link rel="canonical" href="https://${w.to}.pagespace.site/about">`);
    expect(at(w.from, 'about')).toBeUndefined();
    expect((await row(w.about)).artifactKey).toBe(`published/${w.to}/about/index.html`);
  });

  it('keeps the newer publish when the main domain changes', async () => {
    const hostname = `${createId()}.example.com`;
    await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active', isPrimary: true });
    const publishes: Promise<unknown>[] = [];
    bucket.afterRead = async () => {
      bucket.afterRead = null;
      // Whichever page is read first, its own publish is the one that must not be written over.
      publishes.push(...[[w.about, 'about'], [w.home, 'home']].map(([pageId, path]) =>
        publishCanvasPage({ pageId, driveId: w.drive, actor: credentialActor(w.owner, null), path })));
      await new Promise((resolve) => setTimeout(resolve, 500));
    };
    expect(await republishDriveCanonical(w.drive)).toBe(2);
    expect(publishes).toHaveLength(2);
    await Promise.all(publishes);

    for (const prefix of [w.from, hostname]) {
      expect(at(prefix, 'about')).toContain('Draft');
      expect(at(prefix, 'about')).toContain(`<link rel="canonical" href="https://${hostname}/about">`);
      expect(at(prefix)).toContain('Draft');
    }
  });

  it('unpublishes a page that is moving', async () => {
    let unpublish: Promise<unknown> = Promise.resolve();
    bucket.afterRead = async () => {
      bucket.afterRead = null;
      unpublish = unpublishPage(w.about);
      await new Promise((resolve) => setTimeout(resolve, 500));
    };
    await changePublishSubdomain(w.drive, w.to);
    await unpublish;

    expect(await row(w.about)).toBeUndefined();
    expect([...bucket.objects.values()].some((body) => body.includes('Published about'))).toBe(false);
  });
});

describe('publishing one page twice at once', () => {
  it('leaves one file, where the page is published', async () => {
    const hostname = `${createId()}.example.com`;
    await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active', publishLandingPageId: w.about });
    await mirrorDriveToCustomHost(w.drive, hostname);
    const actor = credentialActor(w.owner, null);
    await Promise.all(['one', 'two'].map((path) => publishCanvasPage({ pageId: w.about, driveId: w.drive, actor, path })));

    const { path } = await row(w.about);
    const files = (prefix: string) => ['about', 'one', 'two'].filter((candidate) => at(prefix, candidate) !== undefined);
    expect(files(w.from)).toEqual([path]);
    expect(files(hostname)).toEqual([path]);
    expect(at(hostname)).toBe(at(hostname, path));
  });
});

describe('publishing a page that is now in another drive', () => {
  it('serves it there only, at the same path', async () => {
    const hostname = `${createId()}.example.com`;
    await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active', publishLandingPageId: w.about });
    await mirrorDriveToCustomHost(w.drive, hostname);
    expect(at(hostname, 'about')).toBeDefined();
    const other = (await factories.createDrive(w.owner, { publishSubdomain: w.to })).id;
    created.driveIds.push(other);
    await db.update(pages).set({ driveId: other }).where(eq(pages.id, w.about));

    await publishCanvasPage({ pageId: w.about, driveId: other, actor: credentialActor(w.owner, null), path: 'about' });
    expect(at(w.to, 'about')).toBeDefined();
    expect([at(w.from, 'about'), at(hostname, 'about'), at(hostname)]).toEqual([undefined, undefined, undefined]);
    expect(at(hostname, 'home')).toContain('Published home');
    expect(await row(w.about)).toMatchObject({ driveId: other, artifactKey: `published/${w.to}/about/index.html` });

    // The drive it left no longer counts it as one of its pages.
    const next = `next-${createId().slice(0, 10)}`;
    await changePublishSubdomain(w.drive, next);
    expect(at(next, 'home')).toContain('Published home');
    expect(at(next, 'about')).toBeUndefined();
    expect(at(w.to, 'about')).toBeDefined();
    expect(await row(w.about)).toMatchObject({ driveId: other, artifactKey: `published/${w.to}/about/index.html` });
  });

  /** The page moved to another drive, its takedown having failed, with a custom domain on the drive it left. */
  const moved = async () => {
    const hostname = `${createId()}.example.com`;
    await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active', publishLandingPageId: w.about });
    await mirrorDriveToCustomHost(w.drive, hostname);
    const other = (await factories.createDrive(w.owner, { publishSubdomain: w.to })).id;
    created.driveIds.push(other);
    await db.update(pages).set({ driveId: other }).where(eq(pages.id, w.about));
    const actor = credentialActor(w.owner, null);
    return { hostname, other, publish: (driveId: string, pageId = w.about) => publishCanvasPage({ pageId, driveId, actor, path: 'about' }) };
  };

  it('keeps the copies of a page published at the freed path meanwhile', async () => {
    const { hostname, other, publish } = await moved();
    const next = (await factories.createPage(w.drive, { title: 'Next', type: 'CANVAS', content: '<p>Next about</p>' })).id;
    bucket.afterPut = async () => { await publish(w.drive, next); };
    await publish(other);

    expect([at(w.from, 'about'), at(hostname, 'about')]).toEqual([expect.stringContaining('Next about'), expect.stringContaining('Next about')]);
    // The root still showed the page that left.
    expect(at(hostname)).toBeUndefined();
    expect(at(w.to, 'about')).toBeDefined();
  });

  it('keeps the root of a domain that has another landing page by now', async () => {
    const { hostname, other, publish } = await moved();
    bucket.afterPut = async () => {
      await db.update(customDomains).set({ publishLandingPageId: w.home }).where(eq(customDomains.hostname, hostname));
      await mirrorDriveToCustomHost(w.drive, hostname);
    };
    await publish(other);

    expect(at(hostname)).toContain('Published home');
    expect(at(hostname, 'about')).toBeUndefined();
  });

  it('keeps the page where it is when it goes back to the earlier drive', async () => {
    const { hostname, other, publish } = await moved();
    await publish(other);
    await db.update(pages).set({ driveId: w.drive }).where(eq(pages.id, w.about));
    await publish(w.drive);

    expect([at(w.from, 'about'), at(hostname, 'about'), at(hostname)]).not.toContain(undefined);
    expect(at(w.to, 'about')).toBeUndefined();
    expect((await row(w.about)).driveId).toBe(w.drive);
  });

  it('takes the page out of the earlier drive\'s sitemap', async () => {
    const { other, publish } = await moved();
    expect(bucket.objects.get(`published/${w.from}/sitemap.xml`)).toContain('/about');
    await publish(other);
    expect(bucket.objects.get(`published/${w.from}/sitemap.xml`)).not.toContain('/about');
  });

  describe('that was the home page of the drive it left', () => {
    const republished = async (meanwhile?: (hostname: string) => Promise<void>) => {
      const hostname = `${createId()}.example.com`;
      await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active' });
      await mirrorDriveToCustomHost(w.drive, hostname);
      expect([at(w.from), at(hostname)]).toEqual([expect.stringContaining('Published home'), expect.stringContaining('Published home')]);
      const other = (await factories.createDrive(w.owner, { publishSubdomain: w.to })).id;
      created.driveIds.push(other);
      await db.update(pages).set({ driveId: other }).where(eq(pages.id, w.home));
      await db.update(drives).set({ homePageId: null }).where(eq(drives.id, w.drive));
      await meanwhile?.(hostname);
      await publishCanvasPage({ pageId: w.home, driveId: other, actor: credentialActor(w.owner, null), path: 'home' });
      expect(at(w.to, 'home')).toBeDefined();
      expect([at(w.from, 'home'), at(hostname, 'home')]).toEqual([undefined, undefined]);
      return hostname;
    };

    it('leaves nothing at that drive\'s roots', async () => {
      const hostname = await republished();
      expect([at(w.from), at(hostname)]).toEqual([undefined, undefined]);
      expect([at(w.from, 'about'), at(hostname, 'about')]).not.toContain(undefined);
    });

    it('keeps the roots of a drive that has another home page by now', async () => {
      const hostname = await republished(async (host) => {
        await db.update(drives).set({ homePageId: w.about }).where(eq(drives.id, w.drive));
        await publishCanvasPage({ pageId: w.about, driveId: w.drive, actor: credentialActor(w.owner, null), path: 'about' });
        await mirrorDriveToCustomHost(w.drive, host);
      });
      expect(at(w.from)).toBe(at(w.from, 'about'));
      expect(at(hostname)).toBe(at(hostname, 'about'));
      expect([at(w.from), at(hostname)]).not.toContain(undefined);
    });

    it('shows the home page set since at every root, also when that did not reach the site before', async () => {
      const hostname = await republished(async () => {
        await db.update(drives).set({ homePageId: w.about }).where(eq(drives.id, w.drive));
      });
      expect(at(hostname)).toContain('Published about');
      expect(at(w.from)).toContain('Published about');
    });

    it('leaves nothing at the roots when the home page set since is not published', async () => {
      const hostname = await republished(async () => {
        const draft = (await factories.createPage(w.drive, { title: 'Next home', type: 'CANVAS', content: '<p>Not out</p>' })).id;
        await db.update(drives).set({ homePageId: draft }).where(eq(drives.id, w.drive));
      });
      expect([at(w.from), at(hostname)]).toEqual([undefined, undefined]);
    });

    it('keeps the root of a domain with its own landing page', async () => {
      const hostname = await republished(async (host) => {
        await db.update(customDomains).set({ publishLandingPageId: w.about }).where(eq(customDomains.hostname, host));
        await mirrorDriveToCustomHost(w.drive, host);
      });
      expect(at(w.from)).toBeUndefined();
      expect(at(hostname)).toContain('Published about');
    });
  });

  describe('when the upload fails', () => {
    /** The home page of two drives in turn, its takedown at the move having failed or not. */
    const failing = async (failed: (key: string) => boolean, takenDown: boolean) => {
      const hostname = `${createId()}.example.com`;
      await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active' });
      await mirrorDriveToCustomHost(w.drive, hostname);
      const other = (await factories.createDrive(w.owner, { publishSubdomain: w.to })).id;
      created.driveIds.push(other);
      if (takenDown) await unpublishPage(w.home);
      await db.update(pages).set({ driveId: other }).where(eq(pages.id, w.home));
      await db.update(drives).set({ homePageId: null }).where(eq(drives.id, w.drive));
      await db.update(drives).set({ homePageId: w.home }).where(eq(drives.id, other));
      const publish = () => publishCanvasPage({ pageId: w.home, driveId: other, actor: credentialActor(w.owner, null), path: 'home' });
      bucket.failPut = failed;
      await expect(publish()).rejects.toThrow('storage is down');
      bucket.failPut = null;
      return { hostname, publish, here: () => [at(w.to), at(w.to, 'home')], left: () => [at(w.from), at(w.from, 'home'), at(hostname), at(hostname, 'home')] };
    };
    const slug = (key: string) => key === `published/${w.to}/home/index.html`;
    const root = (key: string) => key === `published/${w.to}/index.html`;

    it.each([['page', slug], ['root', root]] as const)('leaves nothing in either drive when it was taken down at the move: %s', async (_name, failed) => {
      const { here, left } = await failing(failed, true);
      expect([...here(), ...left()].filter(Boolean)).toEqual([]);
      expect(await row(w.home)).toBeUndefined();
    });

    it.each([['page', slug], ['root', root]] as const)('keeps the record of the earlier drive, so the next publish clears that one: %s', async (_name, failed) => {
      const { here, left, publish } = await failing(failed, false);
      expect(here().filter(Boolean)).toEqual([]);
      expect(await row(w.home)).toMatchObject({ driveId: w.drive, path: 'home', artifactKey: `published/${w.from}/home/index.html` });

      await publish();
      expect(here().every(Boolean)).toBe(true);
      expect(left().filter(Boolean)).toEqual([]);
      expect(await row(w.home)).toMatchObject({ artifactKey: `published/${w.to}/home/index.html` });
    });
  });

  it('finishes when two pages change places', async () => {
    const { other, publish } = await moved();
    const back = (await factories.createPage(other, { title: 'Back', type: 'CANVAS', content: '<p>Back</p>' })).id;
    const actor = credentialActor(w.owner, null);
    await publishCanvasPage({ pageId: back, driveId: other, actor, path: 'back' });
    await db.update(pages).set({ driveId: w.drive }).where(eq(pages.id, back));
    await Promise.all([publish(other), publishCanvasPage({ pageId: back, driveId: w.drive, actor, path: 'back' })]);

    expect([at(w.to, 'about'), at(w.from, 'back')]).not.toContain(undefined);
    expect([at(w.from, 'about'), at(w.to, 'back')]).toEqual([undefined, undefined]);
  });
});

describe('another home page', () => {
  let plain: string;
  let own: string;
  const setHome = (homePageId: string | null) => db.update(drives).set({ homePageId }).where(eq(drives.id, w.drive));
  const roots = () => [at(w.from), at(plain)];

  beforeEach(async () => {
    if (!dbAvailable) return;
    [plain, own] = [`plain-${createId()}.example.com`, `own-${createId()}.example.com`];
    await db.insert(customDomains).values([
      { driveId: w.drive, hostname: plain, status: 'verified' },
      { driveId: w.drive, hostname: own, status: 'active', publishLandingPageId: w.home },
    ]);
    for (const host of [plain, own]) await mirrorDriveToCustomHost(w.drive, host);
    for (const html of [...roots(), at(own)]) expect(html).toContain('Published home');
  });

  afterEach(() => expect(at(own)).toContain('Published home'));

  it('that is published is at every root, except of a domain with its own landing page', async () => {
    await setHome(w.about);
    await syncPublishedHomeRoot(w.drive);
    expect(at(w.from, 'about')).toContain('Published about');
    expect(roots()).toEqual([at(w.from, 'about'), at(w.from, 'about')]);
  });

  it('that is not published leaves the roots empty', async () => {
    const draft = (await factories.createPage(w.drive, { title: 'Next', type: 'CANVAS', content: '<p>Not out</p>' })).id;
    await setHome(draft);
    await syncPublishedHomeRoot(w.drive);
    expect(roots()).toEqual([undefined, undefined]);
    expect(at(plain, 'home')).toContain('Published home');
  });

  it('that is still published in the drive it came from leaves the roots empty', async () => {
    const other = (await factories.createDrive(w.owner, { publishSubdomain: w.to })).id;
    created.driveIds.push(other);
    const guest = (await factories.createPage(other, { title: 'Guest', type: 'CANVAS', content: '<p>Guest</p>' })).id;
    await publishCanvasPage({ pageId: guest, driveId: other, actor: credentialActor(w.owner, null), path: 'guest' });
    await db.update(pages).set({ driveId: w.drive }).where(eq(pages.id, guest));
    await setHome(guest);
    await syncPublishedHomeRoot(w.drive);
    expect(roots()).toEqual([undefined, undefined]);
  });

  it('none at all leaves the roots empty', async () => {
    await setHome(null);
    await syncPublishedHomeRoot(w.drive);
    expect(roots()).toEqual([undefined, undefined]);
  });

  it('empties the root of a domain that is not serving', async () => {
    await db.update(customDomains).set({ status: 'failed' }).where(eq(customDomains.hostname, plain));
    await setHome(w.about);
    await syncPublishedHomeRoot(w.drive);
    expect(at(plain)).toBeUndefined();
    expect(at(w.from)).toContain('Published about');
  });

  it('is tried once more when a copy fails', async () => {
    await setHome(w.about);
    let tries = 0;
    bucket.failCopy = (key) => key === `published/${plain}/index.html` && ++tries === 1;
    await syncPublishedHomeRoot(w.drive);
    expect(roots()).toEqual([at(w.from, 'about'), at(w.from, 'about')]);
    expect(tries).toBe(2);
  });

  it('reaches the other roots when one keeps failing', async () => {
    await setHome(w.about);
    bucket.failCopy = (key) => key === `published/${w.from}/index.html`;
    await expect(syncPublishedHomeRoot(w.drive)).resolves.toBeUndefined();
    expect(at(plain)).toContain('Published about');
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

  describe('chosen before the site has an address', () => {
    const first = (may: boolean) => ({ actor: credentialActor(w.owner, null), canEdit: async () => may });
    let hostname: string;

    beforeEach(async () => {
      if (!dbAvailable) return;
      hostname = `${createId()}.example.com`;
      const own = (await factories.createPage(w.drive, { title: 'Own', type: 'CANVAS', content: '<p>Domain 404</p>' })).id;
      await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active', publishNotFoundPageId: own });
      await db.delete(publishedPages).where(eq(publishedPages.driveId, w.drive));
      await db.delete(publishedNotFoundFiles).where(eq(publishedNotFoundFiles.driveId, w.drive));
      await db.update(drives).set({ publishSubdomain: null }).where(eq(drives.id, w.drive));
      bucket.objects.clear();
    });

    it('is served once the address is set by someone who may publish it, on a domain with its own too', async () => {
      await changePublishSubdomain(w.drive, w.to, first(true));
      expect(served(w.to)).toContain('Chosen 404');
      expect(served(hostname)).toContain('Domain 404');
    });

    it('is served once the first publish sets the address', async () => {
      await publishCanvasPage({ pageId: w.about, driveId: w.drive, ...first(true), path: 'about', subdomain: w.to });
      expect(at(w.to, 'about')).toBeDefined();
      expect(served(w.to)).toContain('Chosen 404');
      expect(served(hostname)).toContain('Domain 404');
    });

    it('waits when that person may not publish it', async () => {
      await publishCanvasPage({ pageId: w.about, driveId: w.drive, ...first(false), path: 'about', subdomain: w.to });
      expect(served(w.to)).toContain('Page not found');
      expect(served(hostname)).toContain('Page not found');
    });

    it('is not published by a later address', async () => {
      await changePublishSubdomain(w.drive, w.from, first(false));
      await changePublishSubdomain(w.drive, w.to, first(true));
      expect(served(w.to)).toContain('Page not found');
    });

    it('has the files the person setting the address can open', async () => {
      const member = (await factories.createUser()).id;
      created.userIds.push(member);
      await factories.createDriveMember(w.drive, member, { role: 'MEMBER', acceptedAt: new Date() });
      const [closedHash, openHash] = ['e'.repeat(64), 'f'.repeat(64)];
      const file = { type: 'FILE' as const, mimeType: 'image/png' };
      const closed = (await factories.createPage(w.drive, { ...file, title: 'Closed', isPrivate: true, contentHash: closedHash })).id;
      const open = (await factories.createPage(w.drive, { ...file, title: 'Open', contentHash: openHash })).id;
      await write(`<img src="/api/files/${closed}/view"><img src="/api/files/${open}/view">`);

      await changePublishSubdomain(w.drive, w.to, { actor: credentialActor(member, null), canEdit: async () => true });
      expect(served(w.to)).toContain(`assets/${openHash}`);
      expect(served(w.to)).not.toContain(closedHash);
    });
  });

  describe('is what somebody published', () => {
    const publishAbout = () => publishCanvasPage({ pageId: w.about, driveId: w.drive, actor: credentialActor(w.owner, null), path: 'about' });
    const source = async (prefix = w.from) =>
      (await db.select().from(publishedNotFoundFiles).where(eq(publishedNotFoundFiles.prefix, prefix)))[0]?.pageId;
    const choose = (pageId: string | null) => db.update(drives).set({ notFoundPageId: pageId }).where(eq(drives.id, w.drive));
    const setTrashed = (isTrashed: boolean) => db.update(pages).set({ isTrashed }).where(eq(pages.id, notFound));
    const unpublishIt = () => unpublishTrashed([notFound], { below: false, canView: async () => true, canEdit: async () => true });
    const domain = async () => {
      const hostname = `${createId()}.example.com`;
      await db.insert(customDomains).values({ driveId: w.drive, hostname, status: 'active' });
      await mirrorDriveToCustomHost(w.drive, hostname, renderDomainNotFoundOverride);
      return hostname;
    };

    it('so back from the trash it is not served by publishing another page, but by publishing it', async () => {
      await setTrashed(true);
      await unpublishIt();
      await setTrashed(false);
      await publishAbout();
      expect(served()).toContain('Page not found');
      expect(await source()).toBeNull();

      await publishCanvasPage({ pageId: notFound, driveId: w.drive, actor: credentialActor(w.owner, null) });
      expect(served()).toContain('Chosen 404');
      expect(await source()).toBe(notFound);
    });

    it('so one that was chosen without reaching the site is not served by publishing another page', async () => {
      const second = (await factories.createPage(w.drive, { title: 'Second', type: 'CANVAS', content: '<p>Second 404</p>' })).id;
      await choose(second);
      await publishAbout();
      expect(served()).toContain('Page not found');

      bucket.objects.delete(`published/${w.from}/404.html`);
      await publishAbout();
      expect(served()).toContain('Page not found');
    });

    it('and with a domain that chose its own', async () => {
      const second = (await factories.createPage(w.drive, { title: 'Second', type: 'CANVAS', content: '<p>Second 404</p>' })).id;
      const hostname = await domain();
      await db.update(customDomains).set({ publishNotFoundPageId: second }).where(eq(customDomains.hostname, hostname));
      await publishAbout();
      expect(served(hostname)).toContain('Chosen 404');

      await regeneratePublishedSiteFiles(w.drive, { pageId: second, actor: credentialActor(w.owner, null) });
      expect(served(hostname)).toContain('Second 404');
      expect([await source(), await source(hostname)]).toEqual([notFound, second]);
    });

    it('and goes with that page to the trash, on every address, also when another one is chosen by then', async () => {
      const hostname = await domain();
      expect([served(hostname), await source(hostname)]).toEqual([served(), notFound]);
      await choose(null);
      await setTrashed(true);
      expect(await unpublishIt()).toEqual({ unpublished: 1, stillPublished: [], siteUnchecked: false });
      for (const prefix of [w.from, hostname]) {
        expect(served(prefix)).toContain('Page not found');
        expect(await source(prefix)).toBeNull();
      }
    });

    it('and is known at a new subdomain', async () => {
      await changePublishSubdomain(w.drive, w.to);
      expect(await source(w.to)).toBe(notFound);
    });

    it('and is taken to be the chosen page where that was not recorded, until that page goes to the trash', async () => {
      const hostname = await domain();
      await db.delete(publishedNotFoundFiles).where(eq(publishedNotFoundFiles.driveId, w.drive));
      await publishAbout();
      expect([served(), served(hostname)]).toEqual([expect.stringContaining('Chosen 404'), expect.stringContaining('Chosen 404')]);

      await setTrashed(true);
      await unpublishIt();
      expect([served(), served(hostname)]).toEqual([expect.stringContaining('Page not found'), expect.stringContaining('Page not found')]);
    });

    it('and still names the page once that is deleted', async () => {
      await db.delete(pages).where(eq(pages.id, notFound));
      expect(await source()).toBe(notFound);
      await publishAbout();
      expect(served()).toContain('Page not found');
    });

    it('and not a file another drive left at the address', async () => {
      const other = (await factories.createDrive(w.owner)).id;
      created.driveIds.push(other);
      await db.update(publishedNotFoundFiles).set({ driveId: other }).where(eq(publishedNotFoundFiles.prefix, w.from));
      await publishAbout();
      expect(served()).toContain('Page not found');
    });

    it('and is left alone when a page goes to the trash that was in a file at an address its drive has left', async () => {
      const other = (await factories.createDrive(w.owner)).id;
      created.driveIds.push(other);
      await db.insert(publishedNotFoundFiles).values({ prefix: w.to, driveId: other, pageId: w.about });
      bucket.objects.set(`published/${w.to}/404.html`, 'Another site');
      await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, w.about));
      await unpublishTrashed([w.about], { below: false, canView: async () => true, canEdit: async () => true });
      expect(served(w.to)).toBe('Another site');
    });

    it('and comes back from the trash with the files the person restoring it can open', async () => {
      const member = (await factories.createUser()).id;
      created.userIds.push(member);
      await factories.createDriveMember(w.drive, member, { role: 'MEMBER', acceptedAt: new Date() });
      const [closedHash, openHash] = ['c'.repeat(64), 'd'.repeat(64)];
      const file = { type: 'FILE' as const, mimeType: 'image/png' };
      const closed = (await factories.createPage(w.drive, { ...file, title: 'Closed', isPrivate: true, contentHash: closedHash })).id;
      const open = (await factories.createPage(w.drive, { ...file, title: 'Open', contentHash: openHash })).id;
      await write(`<p>Restored 404</p><img src="/api/files/${closed}/view"><img src="/api/files/${open}/view">`);

      await serveRestoredNotFoundPages([w.about, notFound], { actor: credentialActor(member, null), canEdit: async () => true });
      expect(served()).toContain('Restored 404');
      expect(served()).toContain(`assets/${openHash}`);
      expect(served()).not.toContain(closedHash);
    });
  });
});
