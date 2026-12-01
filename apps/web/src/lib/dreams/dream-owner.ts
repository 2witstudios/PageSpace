/**
 * Who an agent's dreams belong to (D10, decided on PR #3072): the owner (lead) of the agent's drive. Dreams read that
 * person's conversations with the agent and run on their credits, so only they may turn dreaming on or off, or start
 * one (`isDriveLead`); an editor of a shared agent sees the switch but cannot change it.
 */

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';

/** The owner of the drive `pageId` lives in, or null when the page does not exist. */
export async function getDreamOwnerId(pageId: string): Promise<string | null> {
  const [row] = await db
    .select({ ownerId: drives.ownerId })
    .from(pages)
    .innerJoin(drives, eq(drives.id, pages.driveId))
    .where(eq(pages.id, pageId))
    .limit(1);
  return row?.ownerId ?? null;
}
