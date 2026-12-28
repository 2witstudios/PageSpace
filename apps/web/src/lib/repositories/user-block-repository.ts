/**
 * User-to-user blocking (App Review Guideline 1.2).
 *
 * A block is a `connections` row with status BLOCKED, whichever direction the
 * pair was stored in. It needs no prior connection: people who share a drive can
 * message each other without one, so blocking inserts the row when none exists.
 * Existing readers already honour it — conversation creation refuses a BLOCKED
 * pair — and `isBlockedBetween` extends that to messages in an existing
 * conversation.
 *
 * The first block stands: one row per pair holds one `blockedBy`, and only that
 * person can lift it. The other person's attempt to block, unblock or otherwise
 * change the row is refused, never reported as done.
 */
import { db } from '@pagespace/db/db';
import { and, eq, ne, or } from '@pagespace/db/operators';
import { connections } from '@pagespace/db/schema/social';

type Connection = typeof connections.$inferSelect;

/** The 409 text for any refused change. Says nothing about a block, or whose it is. */
export const CONNECTION_CHANGE_REFUSED = 'That change could not be made. Nothing was updated.';

const MAX_BLOCK_ATTEMPTS = 5;

const pair = (a: string, b: string) =>
  or(
    and(eq(connections.user1Id, a), eq(connections.user2Id, b)),
    and(eq(connections.user1Id, b), eq(connections.user2Id, a)),
  );

export async function isBlockedBetween(userA: string, userB: string): Promise<boolean> {
  const [row] = await db
    .select({ id: connections.id })
    .from(connections)
    .where(and(pair(userA, userB), eq(connections.status, 'BLOCKED')))
    .limit(1);
  return row !== undefined;
}

export type BlockResult = { blocked: true; connection: Connection } | { blocked: false };

/**
 * Block `targetId`. Each write names the state it expects, so losing a race (to an
 * accept, a delete, a new request or the other person's block) writes nothing and
 * the pair is read again. `blocked: false` means the other person's block stands.
 */
export async function blockUser(blockerId: string, targetId: string): Promise<BlockResult> {
  // The order every other insert uses, so the unique pair key catches a concurrent one.
  const [user1Id, user2Id] = [blockerId, targetId].sort();

  for (let attempt = 0; attempt < MAX_BLOCK_ATTEMPTS; attempt++) {
    const rows = await db.select().from(connections).where(pair(blockerId, targetId));
    const blocks = rows.filter((row) => row.status === 'BLOCKED');
    const own = blocks.find((row) => row.blockedBy === blockerId);
    if (own) return { blocked: true, connection: own };
    if (blocks.length > 0) return { blocked: false };

    const block = { status: 'BLOCKED', blockedBy: blockerId, blockedAt: new Date() } as const;
    const [written] = rows.length > 0
      ? await db
          .update(connections)
          .set(block)
          .where(and(pair(blockerId, targetId), ne(connections.status, 'BLOCKED')))
          .returning()
      : await db
          .insert(connections)
          .values({ user1Id, user2Id, requestedBy: blockerId, ...block })
          .onConflictDoNothing({ target: [connections.user1Id, connections.user2Id] })
          .returning();
    if (written) return { blocked: true, connection: written };
  }
  throw new Error('Could not record the block: the connection kept changing');
}

export type UnblockResult = 'lifted' | 'not_blocked' | 'refused';

/** Lifts a block this user placed: the row is removed. `refused` when the block is the other person's. */
export async function unblockUser(blockerId: string, targetId: string): Promise<UnblockResult> {
  const removed = await db
    .delete(connections)
    .where(and(pair(blockerId, targetId), eq(connections.status, 'BLOCKED'), eq(connections.blockedBy, blockerId)))
    .returning({ id: connections.id });
  if (removed.length > 0) return 'lifted';
  return (await isBlockedBetween(blockerId, targetId)) ? 'refused' : 'not_blocked';
}
