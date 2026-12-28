/**
 * The one way a PENDING connection is inserted: an in-app request, an email invite to
 * an existing member, and an accepted email invite.
 *
 * The unique key covers the ordered pair only, and blocks were once stored as
 * (blocker, target) in that order. So a sorted insert alone could land beside a
 * reversed row and open a connection past a block. Both directions are read first;
 * the key then settles a race, because every current writer inserts the sorted pair.
 */
import { db } from '@pagespace/db/db';
import { and, desc, eq, or } from '@pagespace/db/operators';
import { connections } from '@pagespace/db/schema/social';

type Connection = typeof connections.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Transaction;

/** Rows for two people, whichever direction they were stored in. */
export const connectionPair = (a: string, b: string) =>
  or(
    and(eq(connections.user1Id, a), eq(connections.user2Id, b)),
    and(eq(connections.user1Id, b), eq(connections.user2Id, a)),
  );

/** The pair's connection. When older data holds a row in each direction, a block wins. */
export async function findPairConnection(a: string, b: string, executor: Executor = db): Promise<Connection | null> {
  const [row] = await executor
    .select()
    .from(connections)
    .where(connectionPair(a, b))
    // The enum sorts PENDING, ACCEPTED, BLOCKED.
    .orderBy(desc(connections.status))
    .limit(1);
  return row ?? null;
}

export type RequestConnectionResult =
  | { ok: true; connection: Connection }
  /** `status` of the connection already there. */
  | { ok: false; status: Connection['status'] };

/** What the requester is told for each. The BLOCKED text must not mention a block. */
export const CONNECTION_EXISTS_ERROR: Record<Connection['status'], string> = {
  ACCEPTED: 'Already connected with this user',
  PENDING: 'Connection request already pending',
  BLOCKED: 'Cannot send connection request',
};

export async function requestConnection(
  input: { requesterId: string; targetId: string; requestMessage: string | null },
  executor: Executor = db,
): Promise<RequestConnectionResult> {
  const { requesterId, targetId, requestMessage } = input;
  const existing = await findPairConnection(requesterId, targetId, executor);
  if (existing) return { ok: false, status: existing.status };

  const [user1Id, user2Id] = [requesterId, targetId].sort();
  const [connection] = await executor
    .insert(connections)
    .values({ user1Id, user2Id, status: 'PENDING', requestedBy: requesterId, requestMessage })
    .onConflictDoNothing({ target: [connections.user1Id, connections.user2Id] })
    .returning();
  if (connection) return { ok: true, connection };

  // Another insert won. If its row is already gone too, refuse with the text that claims least.
  const winner = await findPairConnection(requesterId, targetId, executor);
  return { ok: false, status: winner?.status ?? 'BLOCKED' };
}
