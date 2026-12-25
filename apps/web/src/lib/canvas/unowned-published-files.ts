import { PARKED_PREFIX, PUBLISHED_PREFIX, publicKeyOf } from '@pagespace/lib/organizations/published-visibility-core';

/**
 * Which stored public files no longer have a page behind them, or one that is in the trash. Pure: the script that lists them
 * (`apps/web/scripts/list-unowned-published-files.ts`) reads the bucket and the database and changes neither.
 */

const SITE_FILES: ReadonlySet<string> = new Set(['robots.txt', 'sitemap.xml', '404.html']);

/** Of a page in the trash: since when, as far as that is known. */
export interface Trashed {
  since: string | null;
}

export interface SiteRecord {
  driveId: string;
  /** The drive's subdomain or a custom domain's hostname. */
  prefix: string;
  /** The page served at this address's root, if any. */
  rootPageId: string | null;
  /** The address's 404 page is made from a page in the trash. */
  notFoundTrashed: Trashed | null;
}

export interface PublishRecord {
  pageId: string;
  driveId: string;
  path: string;
  artifactKey: string;
  trashed: Trashed | null;
}

export interface UnownedFile {
  key: string;
  /**
   * `no_site`: no drive or custom domain has this address. `old_address`: the same, but a published page's record still
   * names the file. `no_home`: an address's root file without a published page to serve there. `no_page`: the site
   * exists, without a published page at this path. `in_trash`: the page is in the trash, and still published.
   */
  reason: 'no_site' | 'old_address' | 'no_home' | 'no_page' | 'in_trash';
  /** For `in_trash`: when the page went there. */
  trashedSince?: string | null;
}

export function findUnownedPublishedFiles(
  keys: readonly string[],
  sites: readonly SiteRecord[],
  published: readonly PublishRecord[],
): UnownedFile[] {
  const byDrive = new Map<string, PublishRecord[]>();
  for (const row of published) byDrive.set(row.driveId, [...(byDrive.get(row.driveId) ?? []), row]);

  // One file can serve two pages: it counts as in the trash only when all of them are.
  const owners = new Map<string, Trashed | null>();
  const own = (key: string, trashed: Trashed | null) => owners.set(key, owners.get(key) === null ? null : trashed);
  for (const row of published) own(row.artifactKey, row.trashed);
  const prefixes = new Set<string>();
  for (const site of sites) {
    prefixes.add(site.prefix);
    for (const row of byDrive.get(site.driveId) ?? []) {
      own(`${PUBLISHED_PREFIX}${site.prefix}/${row.path ? `${row.path}/` : ''}index.html`, row.trashed);
      if (row.pageId === site.rootPageId) own(`${PUBLISHED_PREFIX}${site.prefix}/index.html`, row.trashed);
    }
    if (site.notFoundTrashed) own(`${PUBLISHED_PREFIX}${site.prefix}/404.html`, site.notFoundTrashed);
  }

  const unowned: UnownedFile[] = [];
  for (const key of keys) {
    // A paused site's files sit under `suspended/`, at the same place.
    const publicKey = key.startsWith(PARKED_PREFIX) ? publicKeyOf(key) : key;
    if (!publicKey?.startsWith(PUBLISHED_PREFIX)) continue;
    const [prefix, ...rest] = publicKey.slice(PUBLISHED_PREFIX.length).split('/');
    const path = rest.join('/');
    const owner = owners.get(publicKey);
    if (owner) unowned.push({ key, reason: 'in_trash', trashedSince: owner.since });
    else if (!prefixes.has(prefix)) unowned.push({ key, reason: owner === null ? 'old_address' : 'no_site' });
    else if (owner === undefined && !SITE_FILES.has(path)) unowned.push({ key, reason: path === 'index.html' ? 'no_home' : 'no_page' });
  }
  return unowned;
}
