import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';

/**
 * SPEND-7: an AI call's spend is attributed to the drive of the SESSION it runs in — the
 * conversation it answers — never to the drive an agent page lives in. A global
 * conversation has no drive (SPEND-8: personal credits); a drive conversation names its
 * drive; a page conversation runs in its page's drive. A conversation created through the
 * API (`client`) is continued on its agent's page, so it runs in that page's drive, as a
 * message typed there does; one that names no agent has no drive.
 */
export async function conversationSessionDriveId(conversation: {
  type: string;
  contextId: string | null;
  agentPageId: string | null;
}): Promise<string | null> {
  if (conversation.type === 'drive') return conversation.contextId;
  const pageId = conversation.type === 'page' ? conversation.contextId : conversation.type === 'client' ? conversation.agentPageId : null;
  if (!pageId) return null;
  const [page] = await db
    .select({ driveId: pages.driveId })
    .from(pages)
    .where(eq(pages.id, pageId))
    .limit(1);
  return page?.driveId ?? null;
}
