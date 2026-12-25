/**
 * Telling a page that was made as somebody's built-in Imago from any other page.
 *
 * A live Imago page is named by `user_builtin_agents`. One that was replaced or retired has no pointer any more, but
 * the page's `create` entry in the activity log stays, and only provisioning writes one as `system`.
 */

import { db } from '@pagespace/db/db';
import { inArray, sql, type SQL, type SQLWrapper } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { BUILTIN_AGENTS } from './builtin-agents';

export const CURRENT_IMAGO_TITLES: readonly string[] = BUILTIN_AGENTS.map((agent) => agent.title);

/** The titles the retired keys (`RETIRED_BUILTIN_AGENT_KEYS`) were provisioned under. */
const RETIRED_IMAGO_TITLES: readonly string[] = ['Imago Planner', 'Imago Researcher'];

/** In a query: provisioning made `pageId` under one of `titles`, for `ownerId` when one is given. */
export function provisionedAsImago(
  pageId: SQLWrapper,
  { titles, ownerId }: { titles: readonly string[]; ownerId?: SQLWrapper },
): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${activityLogs}
    WHERE ${activityLogs.pageId} = ${pageId}
      ${ownerId ? sql`AND ${activityLogs.userId} = ${ownerId}` : sql``}
      AND ${activityLogs.operation} = 'create'
      AND ${activityLogs.changeGroupType} = 'system'
      AND ${inArray(activityLogs.resourceTitle, [...titles])}
  )`;
}

/** In a query: `pageId` (a column or expression, NULL allowed) is a built-in Imago page, or was one. */
export function isOrWasImagoPage(pageId: SQLWrapper): SQL<boolean> {
  return sql<boolean>`(
    EXISTS (SELECT 1 FROM ${userBuiltinAgents} WHERE ${userBuiltinAgents.pageId} = ${pageId})
    OR ${provisionedAsImago(pageId, { titles: [...CURRENT_IMAGO_TITLES, ...RETIRED_IMAGO_TITLES] })}
  )`;
}

/** Which of `pageIds` are a built-in Imago page, or were one. */
export async function findPagesMadeAsImago(pageIds: readonly string[]): Promise<Set<string>> {
  if (pageIds.length === 0) return new Set();
  const rows = await db
    .select({ id: pages.id })
    .from(pages)
    .where(sql`${inArray(pages.id, [...new Set(pageIds)])} AND ${isOrWasImagoPage(sql`"pages"."id"`)}`);
  return new Set(rows.map((row) => row.id));
}
