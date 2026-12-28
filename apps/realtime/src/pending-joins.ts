/**
 * The joins of one socket that are still waiting for the database.
 *
 * A join checks access before it enters its room; a leave runs at once. Without this, a leave that arrives during
 * the check finds nothing to leave, and the join then enters a room (or lists a viewer) the client has already left.
 * A leave cancels every join of its room that is pending when it arrives. A join sent after the leave is a new one,
 * with a check of its own, and is not affected.
 */
export interface PendingJoin {
  readonly room: string;
  /** Read after the last await, right before entering the room. */
  readonly cancelled: boolean;
}

export interface PendingJoins {
  start(room: string): PendingJoin;
  finish(join: PendingJoin): void;
  /** The client left `room`. */
  cancel(room: string): void;
  /** The socket closed: nothing it asked for may take effect any more. */
  close(): void;
}

export function createPendingJoins(): PendingJoins {
  const pending = new Set<{ readonly room: string; cancelled: boolean }>();
  let closed = false;

  return {
    start(room) {
      const join = { room, cancelled: closed };
      pending.add(join);
      return join;
    },
    finish(join) {
      pending.delete(join);
    },
    cancel(room) {
      for (const join of pending) if (join.room === room) join.cancelled = true;
    },
    close() {
      closed = true;
      for (const join of pending) join.cancelled = true;
      pending.clear();
    },
  };
}
