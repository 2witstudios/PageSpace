import 'server-only';

import { db } from '@pagespace/db/db';
import { sql } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { publishedNotFoundFiles } from '@pagespace/db/schema/published-pages';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { notFoundFilesFrom, type NotFoundFile } from './not-found-files';
import { buildSiteFileKey, deletePublishedArtifact } from './published-storage';
import { regenerateSiteFilesInTurn } from './publish-page';
import { withSiteLock } from './site-lock';
import type { PublishedAfterAction, StillPublishedPage } from './still-published';
import { unpublishPage } from './unpublish-page';

/**
 * The caller's own access to one page, trashed or not. The batch check answers no for every
 * trashed page, so it cannot be used here.
 */
export interface CallerAccess {
  readonly canView: (pageId: string) => Promise<boolean>;
  readonly canEdit: (pageId: string) => Promise<boolean>;
}

interface SitePage {
  readonly id: string;
  readonly title: string;
  readonly isPublished: boolean;
  /** Chosen as the 404 page of a site or a custom domain, or still in the file there: shown without being published. */
  readonly isNotFoundPage: boolean;
}

/**
 * The pages a public site shows, published or as its 404 page, among these and, with `below`, the pages under them;
 * only trashed ones with `trashed`.
 */
async function onSiteAmong(
  pageIds: readonly string[],
  { below = false, trashed = false }: { readonly below?: boolean; readonly trashed?: boolean },
): Promise<SitePage[]> {
  if (pageIds.length === 0) return [];
  const roots = sql.join(pageIds.map((id) => sql`${id}`), sql`, `);
  const only = trashed ? sql`AND p."isTrashed" = true` : sql``;
  // UNION, not UNION ALL: a page met twice ends the walk instead of looping.
  const descend = below ? sql`UNION SELECT p.id FROM pages p JOIN acted a ON p."parentId" = a.id ${only}` : sql``;
  const result = await db.execute(sql`
    WITH RECURSIVE acted AS (
      SELECT p.id FROM pages p WHERE p.id IN (${roots}) ${only}
      ${descend}
    ), shown AS (
      SELECT p.id, p.title,
        EXISTS (SELECT 1 FROM published_pages pp WHERE pp.page_id = p.id) AS "isPublished",
        (EXISTS (SELECT 1 FROM ${drives} WHERE ${drives.notFoundPageId} = p.id AND ${drives.publishSubdomain} IS NOT NULL)
          OR EXISTS (SELECT 1 FROM ${customDomains} WHERE ${customDomains.publishNotFoundPageId} = p.id)
          OR EXISTS (
            SELECT 1 FROM ${publishedNotFoundFiles} JOIN ${drives} ON ${drives.id} = ${publishedNotFoundFiles.driveId}
            WHERE ${publishedNotFoundFiles.pageId} = p.id AND (${drives.publishSubdomain} = ${publishedNotFoundFiles.prefix}
              OR EXISTS (SELECT 1 FROM ${customDomains} WHERE ${customDomains.driveId} = ${drives.id} AND ${customDomains.hostname} = ${publishedNotFoundFiles.prefix}))
          )) AS "isNotFoundPage"
      FROM acted a
      JOIN pages p ON p.id = a.id
    )
    SELECT * FROM shown WHERE "isPublished" OR "isNotFoundPage" ORDER BY title, id
  `);
  return result.rows as unknown as SitePage[];
}

/** What the caller is told about these pages. One the caller cannot open is left out without a word. */
async function namedFor(rows: readonly SitePage[], { canView, canEdit }: CallerAccess): Promise<StillPublishedPage[]> {
  const named: StillPublishedPage[] = [];
  for (const { id, title } of rows) {
    if (!(await canView(id))) continue;
    named.push({ pageId: id, title, canUnpublish: await canEdit(id) });
  }
  return named;
}

/**
 * The pages just made private that are still published, for the caller to be told about.
 *
 * Call it after the action. The action has already happened, so a failure here is logged and
 * never turned into a failed answer.
 */
export async function findStillPublished(pageIds: readonly string[], access: CallerAccess): Promise<StillPublishedPage[]> {
  try {
    return await namedFor((await onSiteAmong(pageIds, {})).filter((page) => page.isPublished), access);
  } catch (error) {
    loggers.api.error('Could not look up which pages are still published', error as Error);
    return [];
  }
}

/** Whether moving these pages to the trash takes something off the public site: the pages themselves, or pages below them. */
export async function publishedBeforeTrash(pageIds: readonly string[]): Promise<{ pages: boolean; below: boolean }> {
  const own = await onSiteAmong(pageIds, {});
  const all = await onSiteAmong(pageIds, { below: true });
  return { pages: own.length > 0, below: all.length > own.length };
}

/**
 * Take pages just moved to the trash off the public site, and rebuild a 404 page made from one of them. With `below`,
 * the same goes for every page under them that is in the trash, whether this action trashed it or it was there already.
 * Restoring a page does not publish it again.
 *
 * Call it once the trash has committed. A page whose files could not be removed keeps its published row, so it can be
 * tried again, and is named in the answer. Never throws: `siteUnchecked` says when the site could not be looked at,
 * when a 404 page could not be cleared, or when the pages left could not be named.
 */
export async function unpublishTrashed(
  pageIds: readonly string[],
  { below, ...access }: CallerAccess & { readonly below: boolean },
): Promise<PublishedAfterAction> {
  const takenOff = new Set<string>();
  const failed: SitePage[] = [];
  const sites = new Set<string>();
  let notFoundFiles: NotFoundFile[] = [];
  let siteUnchecked = false;
  try {
    const shown = await onSiteAmong(pageIds, { below, trashed: true });
    for (const page of shown.filter(({ isPublished }) => isPublished)) {
      try {
        const result = await unpublishPage(page.id, { regenerateSiteFiles: false });
        if (!result.unpublished) continue;
        takenOff.add(page.id);
        sites.add(result.driveId);
      } catch (error) {
        loggers.api.error('Could not unpublish a page in the trash', error as Error, { pageId: page.id });
        failed.push(page);
      }
    }
    notFoundFiles = await notFoundFilesFrom(shown.filter(({ isNotFoundPage }) => isNotFoundPage).map(({ id }) => id));
  } catch (error) {
    loggers.api.error('Could not look up what the public site shows of the trash', error as Error);
    siteUnchecked = true;
  }
  // The sitemap, and the generic 404 page in place of a cleared one: in turn with a rendering of that 404 page, which
  // would otherwise be written back.
  for (const driveId of new Set([...sites, ...notFoundFiles.map((file) => file.driveId)])) {
    const files = notFoundFiles.filter((file) => file.driveId === driveId);
    try {
      await withSiteLock(driveId, async () => {
        for (const { pageId, prefix } of files) {
          try {
            await deletePublishedArtifact(buildSiteFileKey(prefix, '404.html'));
            takenOff.add(pageId);
          } catch (error) {
            loggers.api.error('Could not clear a 404 page made from a page in the trash', error as Error, { pageId, driveId });
            siteUnchecked = true;
          }
        }
        await regenerateSiteFilesInTurn(driveId);
      });
    } catch (error) {
      loggers.api.error('Could not rebuild a site after a move to the trash', error as Error, { driveId });
      if (files.length > 0) siteUnchecked = true;
    }
  }

  let stillPublished: StillPublishedPage[] = [];
  try {
    stillPublished = await namedFor(failed, access);
  } catch (error) {
    loggers.api.error('Could not name the pages still published', error as Error);
    siteUnchecked = true;
  }
  return { unpublished: takenOff.size, stillPublished, siteUnchecked };
}
