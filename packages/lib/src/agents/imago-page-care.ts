/**
 * Keeping the built-in Imago page, and the chats on it, in place.
 *
 * The page is structural, like the memory pages: `user_builtin_agents` names it and provisioning assumes it lives in
 * its owner's Home drive. So it is not trashed, erased or moved out of Home; moving it within Home is fine.
 *
 * When provisioning finds the page in the trash it makes a new one, and `carryImagoChats` takes the old one's chats
 * along. A page that still holds such chats is left alone by the purge (`findImagoPagesToKeep`).
 *
 * Erasing an account or a drive does not ask any of this: it removes the drive with everything in it.
 */

import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql } from '@pagespace/db/operators';
import { agentMessageDeliveries } from '@pagespace/db/schema/agent-messages';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { isDriveLead } from '../permissions/drive-relationship';
import { isHomeDrive } from '../services/drive-guards';
import { BUILTIN_AGENTS, BUILTIN_AGENT_KEYS } from './builtin-agents';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<Tx, 'select' | 'selectDistinct'>;

export const IMAGO_PAGE_DELETE_ERROR =
  'Imago is part of your Home drive and cannot be deleted. You can delete its chats one by one instead.';

export const IMAGO_PAGE_MOVE_ERROR =
  'Imago stays in your Home drive. You can still move it to another place within Home.';

/** Which of `pageIds` are somebody's built-in Imago page, in the trash or not. */
export async function findBuiltinImagoPages(pageIds: readonly string[], executor: Reader = db): Promise<Set<string>> {
  if (pageIds.length === 0) return new Set();
  const rows = await executor
    .select({ pageId: userBuiltinAgents.pageId })
    .from(userBuiltinAgents)
    .where(and(inArray(userBuiltinAgents.pageId, [...pageIds]), inArray(userBuiltinAgents.key, [...BUILTIN_AGENT_KEYS])));
  return new Set(rows.map((row) => row.pageId));
}

/**
 * Whether moving `pageIds` to `targetDriveId` would put a built-in Imago page anywhere but its owner's Home. A move
 * within Home, or back into it, is fine.
 */
export async function wouldTakeImagoOutOfHome(
  pageIds: readonly string[],
  targetDriveId: string,
  executor: Reader = db,
): Promise<boolean> {
  if (pageIds.length === 0) return false;
  const rows = await executor
    .select({ userId: userBuiltinAgents.userId })
    .from(userBuiltinAgents)
    .where(and(inArray(userBuiltinAgents.pageId, [...pageIds]), inArray(userBuiltinAgents.key, [...BUILTIN_AGENT_KEYS])));
  if (rows.length === 0) return false;
  const [target] = await executor
    .select({ ownerId: drives.ownerId, kind: drives.kind })
    .from(drives)
    .where(eq(drives.id, targetDriveId))
    .limit(1);
  return rows.some((row) => !target || !isHomeDrive(target) || !isDriveLead(row.userId, target));
}

/** The page a chat is on. The same two links `deleteConversationsForPages` follows. */
const chatPageId = () => sql<string>`CASE WHEN ${conversations.type} = 'page' THEN ${conversations.contextId} ELSE ${conversations.agentPageId} END`;

/**
 * A chat its owner has on a page that was provisioned as their Imago. A replaced page has no pointer any more, but the
 * page's `create` entry in the activity log stays, and only provisioning writes one as `system`.
 */
const isOnProvisionedImagoPage = () => and(
  inArray(conversations.type, ['page', 'client']),
  sql`EXISTS (
    SELECT 1 FROM ${activityLogs}
    WHERE ${activityLogs.pageId} = ${chatPageId()}
      AND ${activityLogs.userId} = ${conversations.userId}
      AND ${activityLogs.operation} = 'create'
      AND ${activityLogs.changeGroupType} = 'system'
      AND ${inArray(activityLogs.resourceTitle, BUILTIN_AGENTS.map((agent) => agent.title))}
  )`,
);

/** Which of `pageIds` may not be erased: a built-in Imago page, or a replaced one that still holds its owner's chats. */
export async function findImagoPagesToKeep(pageIds: readonly string[], executor: Reader = db): Promise<Set<string>> {
  if (pageIds.length === 0) return new Set();
  const keep = await findBuiltinImagoPages(pageIds, executor);
  const holding = await executor
    .selectDistinct({ pageId: chatPageId() })
    .from(conversations)
    .where(and(inArray(chatPageId(), [...pageIds]), isOnProvisionedImagoPage()));
  for (const { pageId } of holding) keep.add(pageId);
  return keep;
}

/** The user's replaced Imago pages, in the trash, that still hold chats of theirs. */
async function findReplacedPagesWithChats(tx: Tx, userId: string): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ pageId: pages.id })
    .from(conversations)
    .innerJoin(pages, and(eq(pages.id, chatPageId()), eq(pages.isTrashed, true), eq(pages.type, 'AI_CHAT')))
    .where(and(eq(conversations.userId, userId), isOnProvisionedImagoPage()));
  return rows.map((row) => row.pageId);
}

/**
 * Bring the user's chats on Imago pages they no longer have to `toPageId`, their live one, with everything that names
 * the page beside the chat: long-chat summaries, wakeups and agent-message deliveries. `replacedPageIds` are the pages
 * the caller just replaced; earlier ones are found here. Returns how many chats moved.
 *
 * Only the owner's own chats move: a page that had left Home may hold other people's. The chats keep their dates.
 * Inside the provisioning transaction, which holds the user-row lock.
 */
export async function carryImagoChats(
  tx: Tx,
  userId: string,
  toPageId: string,
  replacedPageIds: readonly string[],
): Promise<number> {
  const from = [...new Set([...replacedPageIds, ...await findReplacedPagesWithChats(tx, userId)])].filter((id) => id !== toPageId);
  if (from.length === 0) return 0;

  const onContext = and(eq(conversations.type, 'page'), inArray(conversations.contextId, from));
  const onAgent = inArray(conversations.agentPageId, from);
  const moved = await tx
    .update(conversations)
    .set({
      contextId: sql`CASE WHEN ${onContext} THEN ${toPageId} ELSE ${conversations.contextId} END`,
      agentPageId: sql`CASE WHEN ${onAgent} THEN ${toPageId} ELSE ${conversations.agentPageId} END`,
      rev: sql`${conversations.rev} + 1`,
      // Named, or the column's own default would put every old chat at the top of the list.
      updatedAt: sql`${conversations.updatedAt}`,
    })
    .where(and(eq(conversations.userId, userId), sql`(${onContext} OR ${onAgent})`))
    .returning({ id: conversations.id });

  await tx
    .update(conversationCompactions)
    .set({ pageId: toPageId })
    .where(and(
      inArray(conversationCompactions.pageId, from),
      inArray(
        conversationCompactions.conversationId,
        tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.userId, userId)),
      ),
    ));
  await tx
    .update(agentWakeups)
    .set({ agentPageId: toPageId })
    .where(and(eq(agentWakeups.userId, userId), inArray(agentWakeups.agentPageId, from)));
  await tx
    .update(agentMessageDeliveries)
    .set({ agentPageId: toPageId })
    .where(and(eq(agentMessageDeliveries.userId, userId), inArray(agentMessageDeliveries.agentPageId, from)));
  return moved.length;
}
