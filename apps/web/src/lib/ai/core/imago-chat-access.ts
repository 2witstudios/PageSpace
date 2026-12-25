/**
 * WHO MAY REACH A BUILT-IN IMAGO PAGE'S CHATS THROUGH A KEY.
 *
 * Imago works with its owner's own reach, so its chats belong to the whole
 * account and not to the drive its page happens to sit in. They follow the rule
 * the older account-wide chats already follow: a credential limited to some
 * drives does not open them. A signed-in person, and a key for all drives, are
 * not affected.
 *
 * This module is the one place that rule is decided. Routes ask through
 * `checkChatPageScope` (`@/lib/auth/chat-page-scope`), tools through
 * `isChatPageClosed` (`@/lib/ai/tools/actor-permissions`), and queries add
 * `notOnImagoPage`. Each passes whether ITS credential is limited to drives.
 */
import { db } from '@pagespace/db/db';
import { and, inArray, sql, type SQL, type SQLWrapper } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { derivedPageId } from '@/lib/repositories/unified-message-scope';
import { findBuiltinAgentOwner } from './imago-agent-context';

/** Whether the chats on `pageId` are closed to the credential. Asks nothing when it is not limited to drives. */
export async function imagoChatsClosedTo(driveLimited: boolean, pageId: string | null | undefined): Promise<boolean> {
  if (!driveLimited || !pageId) return false;
  return (await findBuiltinAgentOwner(pageId)) !== null;
}

/** The pages among `pageIds` whose chats are closed to the credential. */
export async function closedImagoPagesAmong(driveLimited: boolean, pageIds: string[]): Promise<ReadonlySet<string>> {
  if (!driveLimited || pageIds.length === 0) return new Set();
  const rows = await db
    .select({ pageId: userBuiltinAgents.pageId })
    .from(userBuiltinAgents)
    .where(inArray(userBuiltinAgents.pageId, [...new Set(pageIds)]));
  return new Set(rows.map((row) => row.pageId));
}

/** In a query: `pageId` (a column or expression, NULL allowed) is a built-in Imago page. */
export function onImagoPage(pageId: SQLWrapper): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${userBuiltinAgents} WHERE ${userBuiltinAgents.pageId} = ${pageId})`;
}

/** In a query: `pageId` is no built-in Imago page. */
export function notOnImagoPage(pageId: SQLWrapper): SQL {
  return sql`NOT ${onImagoPage(pageId)}`;
}

/** The chats among `conversationIds` that are closed to the credential: those on a built-in Imago page. */
export async function closedImagoChatsAmong(driveLimited: boolean, conversationIds: string[]): Promise<ReadonlySet<string>> {
  if (!driveLimited || conversationIds.length === 0) return new Set();
  const rows = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(inArray(conversations.id, [...new Set(conversationIds)]), onImagoPage(derivedPageId())));
  return new Set(rows.map((row) => row.id));
}
