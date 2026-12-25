import { PARKED_PREFIX, PUBLISHED_PREFIX, publicKeyOf } from '@pagespace/lib/organizations/published-visibility-core';

/**
 * Which stored public files no longer have a page behind them, or one that is in the trash. Pure: the script that lists them
 * (`apps/web/scripts/list-unowned-published-files.ts`) reads the bucket and the database and changes neither.
 */

const SITE_FILES: ReadonlySet<string> = new Set(['robots.txt', 'sitemap.xml', '404.html']);

export interface SiteRecord {
  driveId: string;
  /** The drive's subdomain or a custom domain's hostname. */
  prefix: string;
  /** The page served at this address's root, if any. */
  rootPageId: string | null;
  /** The address's 404 page is made from a page in the trash. */
  notFoundInTrash: boolean;
}

export interface PublishRecord {
  pageId: string;
  driveId: string;
  path: string;
  artifactKey: string;
  /** The page is in the trash. */
  inTrash: boolean;
}

export interface UnownedFile {
  key: string;
  /**
   * `no_site`: no drive or custom domain has this address. `no_page`: the site exists, without a published page here.
   * `in_trash`: the page is in the trash, and still published.
   */
  reason: 'no_site' | 'no_page' | 'in_trash';
}

export function findUnownedPublishedFiles(
  keys: readonly string[],
  sites: readonly SiteRecord[],
  published: readonly PublishRecord[],
): UnownedFile[] {
  const byDrive = new Map<string, PublishRecord[]>();
  for (const row of published) byDrive.set(row.driveId, [...(byDrive.get(row.driveId) ?? []), row]);

  // One file can serve two pages (a root and its page): it is in the trash only when all of them are.
  const owned = new Map<string, boolean>();
  const own = (key: string, inTrash: boolean) => owned.set(key, (owned.get(key) ?? true) && inTrash);
  for (const row of published) own(row.artifactKey, row.inTrash);
  const prefixes = new Set<string>();
  for (const site of sites) {
    prefixes.add(site.prefix);
    for (const row of byDrive.get(site.driveId) ?? []) {
      own(`${PUBLISHED_PREFIX}${site.prefix}/${row.path ? `${row.path}/` : ''}index.html`, row.inTrash);
      if (row.pageId === site.rootPageId) own(`${PUBLISHED_PREFIX}${site.prefix}/index.html`, row.inTrash);
    }
    if (site.notFoundInTrash) own(`${PUBLISHED_PREFIX}${site.prefix}/404.html`, true);
  }

  const unowned: UnownedFile[] = [];
  for (const key of keys) {
    // A paused site's files sit under `suspended/`, at the same place.
    const publicKey = key.startsWith(PARKED_PREFIX) ? publicKeyOf(key) : key;
    if (!publicKey?.startsWith(PUBLISHED_PREFIX)) continue;
    const inTrash = owned.get(publicKey);
    if (inTrash) unowned.push({ key, reason: 'in_trash' });
    if (inTrash !== undefined) continue;
    const [prefix, ...rest] = publicKey.slice(PUBLISHED_PREFIX.length).split('/');
    if (!prefixes.has(prefix)) unowned.push({ key, reason: 'no_site' });
    else if (!SITE_FILES.has(rest.join('/'))) unowned.push({ key, reason: 'no_page' });
  }
  return unowned;
}
