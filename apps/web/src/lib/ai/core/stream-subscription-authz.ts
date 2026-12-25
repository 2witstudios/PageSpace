import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import {
  canAccessConversation,
  decideConversationAccess,
} from '@pagespace/lib/permissions/conversation-access';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

/**
 * Who may SUBSCRIBE to a server-owned stream.
 *
 * Page access is not the right question. A page channel carries every conversation on
 * that page, and conversations are PRIVATE by default — so authorizing a stream
 * subscription on "can this user view the page" hands one member's private conversation,
 * token by token, to every other member who opens it. That was true of both
 * `/api/ai/chat/active-streams` (which also returns the buffered `parts` snapshot) and
 * `/api/ai/chat/stream-join/[messageId]`.
 *
 * The predicate is `canAccessConversation` (@pagespace/lib/permissions/
 * conversation-access): owner OR (isShared AND page access) — the SAME
 * implementation the realtime `join_conversation` handler enforces at room
 * join, so the three enforcement points cannot drift (Agent-Session SSoT
 * epic, Phase 2). The stream's own owner short-circuits first: you may
 * always watch a stream you started.
 *
 * Fails closed: a conversation with no row is not shared, so a non-owner gets nothing.
 * Page-level authorization still runs first at each call site — this narrows it, it does
 * not replace it.
 */
export const canSubscribeToStream = async ({
  actor,
  streamOwnerId,
  conversationId,
}: {
  /** The subscriber's credential: a shared page conversation is opened through it (sign-in policy included). */
  actor: AccessActor;
  streamOwnerId: string;
  conversationId: string;
}): Promise<boolean> => {
  if (streamOwnerId === actor.userId) return true;

  const [conversation] = await db
    .select({
      userId: conversations.userId,
      isShared: conversations.isShared,
      type: conversations.type,
      contextId: conversations.contextId,
    })
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.isActive, true)))
    .limit(1);

  if (!conversation) return false;
  return canAccessConversation(actor, conversation);
};

/**
 * Batched form of `canSubscribeToStream` for the active-streams listing: returns the
 * subset of `rows` this user may subscribe to. One conversations query regardless of
 * row count; page access resolves per unique page via the shared predicate's own
 * decision core. Call sites are page-scoped routes that already verified the caller's
 * access to THE page, so `hasPageAccess` is true by construction there — encoded
 * explicitly instead of silently assumed.
 */
export const filterSubscribableStreams = async <
  T extends { userId: string; conversationId: string },
>({
  userId,
  rows,
}: {
  userId: string;
  rows: T[];
}): Promise<T[]> => {
  const foreign = rows.filter((r) => r.userId !== userId);
  if (foreign.length === 0) return rows;

  const sharedIds = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(
      inArray(conversations.id, [...new Set(foreign.map((r) => r.conversationId))]),
      eq(conversations.isShared, true),
      eq(conversations.isActive, true),
    ));

  const shared = new Set(sharedIds.map((c) => c.id));
  return rows.filter((r) =>
    decideConversationAccess({
      isOwner: r.userId === userId,
      isShared: shared.has(r.conversationId),
      // Page-scoped call sites verified page access before calling in.
      hasPageAccess: true,
    }),
  );
};
