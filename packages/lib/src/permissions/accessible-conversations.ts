import { db } from '@pagespace/db/db';
import { and, eq, isNull, min, ne, or, sql, type SQL } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { canAccessConversation } from './conversation-access';
import type { AccessActor } from './access-actor';

/**
 * The conversations in `scope` that `actor` may open, as a WHERE condition on `conversations`, so a listing or a
 * search filters before it counts or limits.
 *
 * `canAccessConversation` makes every decision. Its answer depends only on whether the actor owns the row and on the
 * row's sharing, type and context, so it is asked once per such group and the condition names the groups it allowed.
 * A group nothing allowed is never named: no allowed group matches no row.
 *
 * This decides the CONVERSATION. The caller still checks the page or drive it reads through (`canActorViewPage`,
 * `canPrincipalViewPage`), which is also where a scoped credential's limits apply.
 */
export async function accessibleConversations(actor: AccessActor, scope: SQL): Promise<SQL> {
  const isOwn = eq(conversations.userId, actor.userId);
  const groups = await db
    .select({
      userId: min(conversations.userId),
      isShared: conversations.isShared,
      type: conversations.type,
      contextId: conversations.contextId,
    })
    .from(conversations)
    .where(scope)
    .groupBy(isOwn, conversations.isShared, conversations.type, conversations.contextId);

  const allowed = await Promise.all(groups.map(async ({ userId, ...group }) => {
    if (userId === null || !(await canAccessConversation(actor, { userId, ...group }))) return null;
    return and(
      userId === actor.userId ? isOwn : ne(conversations.userId, actor.userId),
      eq(conversations.isShared, group.isShared),
      eq(conversations.type, group.type),
      group.contextId === null ? isNull(conversations.contextId) : eq(conversations.contextId, group.contextId),
    );
  }));
  const conditions = allowed.filter((condition): condition is SQL => Boolean(condition));
  return conditions.length > 0 ? and(scope, or(...conditions))! : sql`false`;
}
