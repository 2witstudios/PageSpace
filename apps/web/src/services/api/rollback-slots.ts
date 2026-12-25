/**
 * How many rollbacks may run at once in this process. A rollback holds a database connection for its transaction and
 * reads through others while it checks access, so rollbacks that together held every connection would wait on each
 * other. Capped at a third of the pool, some connections always stay free. The rest wait their turn before they take
 * a connection, first come first served, and are told to try again when the wait gets too long.
 */
import { NextResponse } from 'next/server';
import { pgErrorCode } from '@pagespace/lib/organizations/repository';

export class RollbackBusyError extends Error {
  constructor() {
    super('Too many changes are being undone right now. Try again in a moment.');
  }
}

/** A run, once it is this person's turn. */
type WithSlot = <T>(personId: string, run: () => Promise<T>) => Promise<T>;

/** At most `limit` runs at once, and per person one running and one waiting; a person's third is refused at once. */
export function createSlots(limit: number, maxWaitMs: number): WithSlot {
  const running = new Set<string>();
  /** In order of arrival. */
  const waiting = new Map<string, () => void>();
  const startWaiting = () => {
    for (const [personId, start] of waiting) {
      if (running.size >= limit) return;
      if (running.has(personId)) continue;
      waiting.delete(personId);
      running.add(personId);
      start();
    }
  };
  const takeTurn = (personId: string) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(personId);
      reject(new RollbackBusyError());
    }, maxWaitMs);
    waiting.set(personId, () => {
      clearTimeout(timer);
      resolve();
    });
  });
  return async (personId, run) => {
    if (running.size < limit && !running.has(personId)) running.add(personId);
    else if (waiting.has(personId)) throw new RollbackBusyError();
    else await takeTurn(personId);
    try {
      return await run();
    } finally {
      running.delete(personId);
      startWaiting();
    }
  };
}

/** The pool's size, read as packages/db/src/db.ts reads it. */
const poolSize = Number.parseInt(process.env.DB_POOL_MAX ?? '', 10) || 10;
const MAX_WAIT_MS = 10_000;

/**
 * Wrap the outermost transaction of a rollback in this: one slot for the whole run, however many changes it undoes.
 * Never nest it, since the inner one could wait for the outer. Throws RollbackBusyError when no slot comes free in time.
 */
export const withRollbackSlot = createSlots(Math.max(1, Math.floor(poolSize / 3)), MAX_WAIT_MS);

const DEADLOCK_DETECTED = '40P01';

/** Postgres ended this change because it and another one waited on each other. Nothing was written. */
const isDeadlock = (error: unknown): boolean => pgErrorCode(error) === DEADLOCK_DETECTED;

/** What a person is told when their change was the one that ended, or null for any other error. */
export const deadlockMessage = (error: unknown): string | null => (isDeadlock(error) ? 'Something else changed at the same time. Try again.' : null);

/** Nothing was written and trying again helps: no turn came in time, or Postgres ended the rollback to break a deadlock. */
export const isRollbackBusy = (error: unknown): boolean => error instanceof RollbackBusyError || isDeadlock(error);

/** The answer when isRollbackBusy, or null for any other error. */
export function rollbackBusyResponse(error: unknown): NextResponse | null {
  if (!isRollbackBusy(error)) return null;
  const message = deadlockMessage(error) ?? new RollbackBusyError().message;
  return NextResponse.json({ error: message, message }, { status: 503, headers: { 'Retry-After': '5' } });
}
