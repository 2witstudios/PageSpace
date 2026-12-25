/**
 * List the files in the publish bucket that no longer have a page behind them, or whose page is in the trash. It only reads: there is no option
 * that deletes, and it calls nothing that writes to the bucket or the database.
 *
 * Run from apps/web against ONE tenant's database at a time, with the same DATABASE_URL and publish-storage env the
 * web app uses there. Bucket and database must belong together: with the wrong pair every file looks unowned.
 *
 *   cd apps/web && bun run list:unowned-published-files
 *
 * One line per file on stdout, `<reason>\t<key>`, sorted; the totals go to stderr. Reasons:
 *   no_site      no drive or custom domain has this address
 *   old_address  the same, but a published page's record still names the file: publish or unpublish that page
 *   no_home      an address's root file, without a published page to serve there
 *   no_page      the site exists, without a published page at this path
 *   in_trash     the page is in the trash, and still published; a third column has the date it went there
 *
 * The bucket is read before the database, so a page published meanwhile is not listed; one unpublished meanwhile
 * can be. Check a file again before acting on it. `assets/` is left out: those files are shared between sites.
 *
 * `bun run` adds `--conditions react-server` (the app modules import `server-only`) and the `@/*` alias override
 * (see tsconfig.census.json).
 */

import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNotNull } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { PARKED_PREFIX, PUBLISHED_PREFIX } from '@pagespace/lib/organizations/published-visibility-core';
import { createPublishedObjectStore } from '@/lib/canvas/published-storage';
import { findUnownedPublishedFiles, type SiteRecord, type Trashed } from '@/lib/canvas/unowned-published-files';

const since = (trashedAt: Date | null): Trashed => ({ since: trashedAt?.toISOString() ?? null });

async function main(): Promise<void> {
  if (process.argv.length > 2) throw new Error('This script takes no arguments');
  const { listKeys } = createPublishedObjectStore();
  const keys = [...(await listKeys(PUBLISHED_PREFIX)), ...(await listKeys(PARKED_PREFIX))];

  const subdomains = await db
    .select({ driveId: drives.id, prefix: drives.publishSubdomain, homePageId: drives.homePageId, notFound: drives.notFoundPageId })
    .from(drives)
    .where(isNotNull(drives.publishSubdomain));
  const domains = await db
    .select({ driveId: customDomains.driveId, prefix: customDomains.hostname, landing: customDomains.publishLandingPageId, homePageId: drives.homePageId, ownNotFound: customDomains.publishNotFoundPageId, notFound: drives.notFoundPageId })
    .from(customDomains)
    .innerJoin(drives, eq(drives.id, customDomains.driveId));
  const publishedRows = await db
    .select({ pageId: publishedPages.pageId, driveId: publishedPages.driveId, path: publishedPages.path, artifactKey: publishedPages.artifactKey, isTrashed: pages.isTrashed, trashedAt: pages.trashedAt })
    .from(publishedPages)
    .innerJoin(pages, eq(pages.id, publishedPages.pageId));

  const notFoundIds = [...subdomains.map((s) => s.notFound), ...domains.map((d) => d.ownNotFound)].filter((id) => id !== null);
  const trashedNotFound = new Map(
    (await db.select({ id: pages.id, trashedAt: pages.trashedAt }).from(pages).where(and(inArray(pages.id, notFoundIds), eq(pages.isTrashed, true)))).map((page) => [page.id, since(page.trashedAt)] as const),
  );
  const notFoundTrashed = (id: string | null) => (id === null ? null : trashedNotFound.get(id) ?? null);
  const published = publishedRows.map(({ isTrashed, trashedAt, ...row }) => ({ ...row, trashed: isTrashed ? since(trashedAt) : null }));

  const sites: SiteRecord[] = [
    ...subdomains.flatMap(({ driveId, prefix, homePageId, notFound }) => (prefix ? [{ driveId, prefix, rootPageId: homePageId, notFoundTrashed: notFoundTrashed(notFound) }] : [])),
    ...domains.map(({ driveId, prefix, landing, homePageId, ownNotFound, notFound }) => ({
      driveId, prefix, rootPageId: landing ?? homePageId, notFoundTrashed: notFoundTrashed(ownNotFound ?? notFound),
    })),
  ];

  const unowned = findUnownedPublishedFiles(keys, sites, published);
  for (const { reason, key, trashedSince } of [...unowned].sort((a, b) => a.key.localeCompare(b.key))) {
    console.log([reason, key, ...(reason === 'in_trash' ? [trashedSince ?? 'unknown'] : [])].join('\t'));
  }
  const REASONS = ['no_site', 'old_address', 'no_home', 'no_page', 'in_trash'] as const;
  const count = (reason: string) => unowned.filter((file) => file.reason === reason).length;
  console.error(`${keys.length} files read, ${unowned.length} listed (${REASONS.map((reason) => `${reason} ${count(reason)}`).join(', ')}). Nothing was changed.`);
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error('Listing aborted:', error instanceof Error ? error.message : 'non-Error value thrown');
    process.exit(1);
  },
);
