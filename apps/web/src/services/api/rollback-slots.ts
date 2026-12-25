/**
 * How many rollbacks may run at once in this process. A rollback holds a database connection for its transaction and
 * reads through others while it checks access, so rollbacks that together held every connection would wait on each
 * other. Capped at a third of the pool, some connections always stay free; the rest wait their turn, first come first
 * served, before they take one.
 */
export function createSlots(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (run) => {
    // A finishing run hands its slot on, so `running` changes only when nobody waits.
    if (running < limit) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

/** The pool's size, read as packages/db/src/db.ts reads it. */
const poolSize = Number.parseInt(process.env.DB_POOL_MAX ?? '', 10) || 10;

/** Wrap the outermost transaction of every rollback in this. Never nest it: the inner one could wait for the outer. */
export const withRollbackSlot = createSlots(Math.max(1, Math.floor(poolSize / 3)));
