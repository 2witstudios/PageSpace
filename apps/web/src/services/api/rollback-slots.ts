/**
 * How many rollbacks may run at once in this process. A rollback holds a database connection for its transaction and
 * reads through others while it checks access, so rollbacks that together held every connection would wait on each
 * other. Capped at a third of the pool, some connections always stay free. The rest wait their turn before they take
 * a connection, first come first served, and are told to try again when the wait gets too long.
 */
import { NextResponse } from 'next/server';

export class RollbackBusyError extends Error {
  constructor() {
    super('Other changes are being undone right now. Nothing was changed; please try again in a moment.');
  }
}

export function createSlots(limit: number, maxWaitMs: number): <T>(run: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting = new Set<() => void>();
  const takeTurn = () => new Promise<void>((resolve, reject) => {
    const start = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      waiting.delete(start);
      reject(new RollbackBusyError());
    }, maxWaitMs);
    waiting.add(start);
  });
  return async (run) => {
    // A finishing run hands its slot on, so `running` changes only when nobody waits.
    if (running < limit) running += 1;
    else await takeTurn();
    try {
      return await run();
    } finally {
      const [next] = waiting;
      if (next) {
        waiting.delete(next);
        next();
      } else {
        running -= 1;
      }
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

/** The answer to a RollbackBusyError, or null for any other error. */
export function rollbackBusyResponse(error: unknown): NextResponse | null {
  if (!(error instanceof RollbackBusyError)) return null;
  return NextResponse.json({ error: error.message, message: error.message }, { status: 503, headers: { 'Retry-After': '5' } });
}
