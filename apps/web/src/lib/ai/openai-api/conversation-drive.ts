import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';

interface ConversationRow {
  id: string;
  type: string;
  contextId: string | null;
}

/**
 * The `drive_id` the API answers for each chat, by chat id. A chat on a page is in that page's drive; every other
 * kind keeps its drive in `contextId`. A chat outlives its owner's access to the page, so a page the caller cannot
 * view answers null: the page may since have moved to a drive they know nothing of.
 */
export async function conversationDriveIds(actor: AccessActor, rows: readonly ConversationRow[]): Promise<Map<string, string | null>> {
  const pageIds = [...new Set(rows.flatMap((row) => (row.type === 'page' && row.contextId ? [row.contextId] : [])))];
  const permissions = pageIds.length === 0 ? null : await getBatchPagePermissions(actor, pageIds);
  const viewable = pageIds.filter((id) => permissions?.get(id)?.canView);
  const found = viewable.length === 0 ? [] : await db
    .select({ id: pages.id, driveId: pages.driveId })
    .from(pages)
    .where(inArray(pages.id, viewable));
  const driveOf = new Map(found.map((page) => [page.id, page.driveId]));
  return new Map(rows.map((row) => [row.id, row.type === 'page' ? driveOf.get(row.contextId ?? '') ?? null : row.contextId]));
}
