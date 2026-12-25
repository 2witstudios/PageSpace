/**
 * WHO MAY REACH A BUILT-IN IMAGO PAGE'S CHATS THROUGH A KEY.
 *
 * Imago works with its owner's own reach, so its chats belong to the whole
 * account and not to the drive its page happens to sit in. They follow the rule
 * the older account-wide chats already follow: a credential limited to some
 * drives does not open them. A signed-in person, and a key for all drives, are
 * not affected.
 *
 * A page that was replaced or retired keeps its chats closed the same way
 * (`imago-page-origin.ts`).
 *
 * This module is the one place that rule is decided. Routes ask through
 * `checkChatPageScope` (`@/lib/auth/chat-page-scope`), tools through
 * `isChatPageClosed` (`@/lib/ai/tools/actor-permissions`), and queries add
 * `notOnImagoPage`. Each passes whether ITS credential is limited to drives; for a
 * tool that is `isRunLimitedToDrives`, which counts scheduled and triggered runs too.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray, or, sql, type SQL, type SQLWrapper } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { findPagesMadeAsImago, isOrWasImagoPage } from '@pagespace/lib/agents/imago-page-origin';
import { derivedPageId } from '@/lib/repositories/unified-message-scope';

/** Whether the chats on `pageId` are closed to the credential. Asks nothing when it is not limited to drives. */
export async function imagoChatsClosedTo(driveLimited: boolean, pageId: string | null | undefined): Promise<boolean> {
  return pageId ? (await closedImagoPagesAmong(driveLimited, [pageId])).has(pageId) : false;
}

/** The pages among `pageIds` whose chats are closed to the credential. */
export async function closedImagoPagesAmong(driveLimited: boolean, pageIds: string[]): Promise<ReadonlySet<string>> {
  return driveLimited ? findPagesMadeAsImago(pageIds) : new Set();
}

/** In a query: `pageId` (a column or expression, NULL allowed) is a built-in Imago page, or was one. */
export function onImagoPage(pageId: SQLWrapper): SQL<boolean> {
  return isOrWasImagoPage(pageId);
}

/** In a query: `pageId` is not, and never was, a built-in Imago page. */
export function notOnImagoPage(pageId: SQLWrapper): SQL {
  return sql`NOT ${isOrWasImagoPage(pageId)}`;
}

/**
 * The chats among `conversationIds` that are closed to the credential: those on a built-in Imago page, and with
 * `accountWide` also those on no page at all, the Global Assistant's.
 */
export async function closedImagoChatsAmong(
  driveLimited: boolean,
  conversationIds: string[],
  { accountWide = false }: { accountWide?: boolean } = {},
): Promise<ReadonlySet<string>> {
  if (!driveLimited || conversationIds.length === 0) return new Set();
  const rows = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(inArray(conversations.id, [...new Set(conversationIds)]), or(
      onImagoPage(derivedPageId()),
      accountWide ? eq(conversations.type, 'global') : undefined,
    )));
  return new Set(rows.map((row) => row.id));
}
