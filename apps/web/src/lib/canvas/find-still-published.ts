import 'server-only';

import { db } from '@pagespace/db/db';
import { sql } from '@pagespace/db/operators';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { StillPublishedPage } from './still-published';

export interface FindStillPublishedOptions {
  /** Also look at the trashed pages below these, when the action trashed them too. */
  readonly trashedBelow?: boolean;
  /**
   * The caller's own access to one page, trashed or not. The batch check answers no for every
   * trashed page, so it cannot be used here.
   */
  readonly canView: (pageId: string) => Promise<boolean>;
  readonly canEdit: (pageId: string) => Promise<boolean>;
}

/**
 * The pages of an action just taken that are still published, for the caller to be told about.
 * A page the caller cannot open is left out without a word.
 *
 * Call it after the action. The action has already happened, so a failure here is logged and
 * never turned into a failed answer.
 */
export async function findStillPublished(
  pageIds: readonly string[],
  { trashedBelow = false, canView, canEdit }: FindStillPublishedOptions,
): Promise<StillPublishedPage[]> {
  if (pageIds.length === 0) return [];
  try {
    const roots = sql.join(pageIds.map((id) => sql`${id}`), sql`, `);
    // UNION, not UNION ALL: a page met twice ends the walk instead of looping.
    const below = trashedBelow
      ? sql`UNION SELECT p.id FROM pages p JOIN acted a ON p."parentId" = a.id WHERE p."isTrashed" = true`
      : sql``;
    const result = await db.execute(sql`
      WITH RECURSIVE acted AS (
        SELECT id FROM pages WHERE id IN (${roots})
        ${below}
      )
      SELECT p.id, p.title
      FROM acted a
      JOIN published_pages pp ON pp.page_id = a.id
      JOIN pages p ON p.id = a.id
      ORDER BY p.title, p.id
    `);
    const found: StillPublishedPage[] = [];
    for (const { id, title } of result.rows as Array<{ id: string; title: string }>) {
      if (!(await canView(id))) continue;
      found.push({ pageId: id, title, canUnpublish: await canEdit(id) });
    }
    return found;
  } catch (error) {
    loggers.api.error('Could not look up which pages are still published', error as Error);
    return [];
  }
}
