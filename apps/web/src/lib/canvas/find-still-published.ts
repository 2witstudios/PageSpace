import 'server-only';

import { db } from '@pagespace/db/db';
import { sql } from '@pagespace/db/operators';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { regeneratePublishedSiteFiles } from './publish-page';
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

interface PublishedRow {
  readonly id: string;
  readonly title: string;
}

/** The published pages among these and, with `below`, the pages under them; only trashed ones with `trashed`. */
async function publishedAmong(
  pageIds: readonly string[],
  { below = false, trashed = false }: { readonly below?: boolean; readonly trashed?: boolean },
): Promise<PublishedRow[]> {
  if (pageIds.length === 0) return [];
  const roots = sql.join(pageIds.map((id) => sql`${id}`), sql`, `);
  const only = trashed ? sql`AND p."isTrashed" = true` : sql``;
  // UNION, not UNION ALL: a page met twice ends the walk instead of looping.
  const descend = below ? sql`UNION SELECT p.id FROM pages p JOIN acted a ON p."parentId" = a.id ${only}` : sql``;
  const result = await db.execute(sql`
    WITH RECURSIVE acted AS (
      SELECT p.id FROM pages p WHERE p.id IN (${roots}) ${only}
      ${descend}
    )
    SELECT p.id, p.title
    FROM acted a
    JOIN published_pages pp ON pp.page_id = a.id
    JOIN pages p ON p.id = a.id
    ORDER BY p.title, p.id
  `);
  return result.rows as unknown as PublishedRow[];
}

/** What the caller is told about these pages. One the caller cannot open is left out without a word. */
async function namedFor(rows: readonly PublishedRow[], { canView, canEdit }: CallerAccess): Promise<StillPublishedPage[]> {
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
    return await namedFor(await publishedAmong(pageIds, {}), access);
  } catch (error) {
    loggers.api.error('Could not look up which pages are still published', error as Error);
    return [];
  }
}

/** Whether moving these pages to the trash takes something off the public site: the pages themselves, or pages below them. */
export async function publishedBeforeTrash(pageIds: readonly string[]): Promise<{ pages: boolean; below: boolean }> {
  const own = await publishedAmong(pageIds, {});
  const all = await publishedAmong(pageIds, { below: true });
  return { pages: own.length > 0, below: all.length > own.length };
}

/**
 * Take pages just moved to the trash off the public site. With `below`, every published page under
 * them that is in the trash comes off too, whether this action trashed it or it was there already.
 * Restoring a page does not publish it again.
 *
 * Call it once the trash has committed. A page whose files could not be removed keeps its
 * published row, so it can be tried again, and is named in the answer.
 */
export async function unpublishTrashed(
  pageIds: readonly string[],
  { below, ...access }: CallerAccess & { readonly below: boolean },
): Promise<PublishedAfterAction> {
  try {
    const failed: PublishedRow[] = [];
    const sites = new Set<string>();
    let unpublished = 0;
    for (const row of await publishedAmong(pageIds, { below, trashed: true })) {
      try {
        const result = await unpublishPage(row.id, { regenerateSiteFiles: false });
        if (!result.unpublished) continue;
        unpublished += 1;
        sites.add(result.driveId);
      } catch (error) {
        loggers.api.error('Could not unpublish a page in the trash', error as Error, { pageId: row.id });
        failed.push(row);
      }
    }
    for (const driveId of sites) await regeneratePublishedSiteFiles(driveId);
    return { unpublished, stillPublished: await namedFor(failed, access) };
  } catch (error) {
    loggers.api.error('Could not unpublish the pages in the trash', error as Error);
    return { unpublished: 0, stillPublished: [] };
  }
}
