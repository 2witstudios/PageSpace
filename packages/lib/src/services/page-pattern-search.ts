/**
 * How every page search runs a pattern a person or an agent typed: on the pages it is given and their sheet rows
 * only, and for a bounded time.
 */
import { db } from '@pagespace/db/db';
import { sql, type SQL } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { inIds } from '../db/in-ids';
import { sheetCellsMatchRegex } from '../sheets/search-sql';

export type PatternSearchIn = 'content' | 'title' | 'both';

/**
 * Whether a page of `pageIds` matches the Postgres regex `pattern`. A CASE because Postgres orders the conditions of a
 * WHERE as it likes: only a CASE guarantees the pattern runs on no other page.
 */
export function pagesMatchPattern(pageIds: Iterable<string>, pattern: string, searchIn: PatternSearchIn): SQL {
  const ids = [...pageIds];
  const title = sql`${pages.title} ~ ${pattern}`;
  const content = sql`${pages.content} ~ ${pattern} OR ${sheetCellsMatchRegex(pattern, ids)}`;
  const matches = searchIn === 'title' ? title : searchIn === 'content' ? content : sql`${title} OR ${content}`;
  return sql`CASE WHEN ${inIds(pages.id, ids)} THEN (${matches}) ELSE false END`;
}

/** Long enough for a real search of a big drive, short enough that a runaway pattern holds no connection. */
const PATTERN_TIMEOUT_MS = '3000';
const POSTGRES_STATEMENT_TIMEOUT_CODE = '57014';

export class PatternTimeoutError extends Error {
  constructor() {
    super('Regex search timed out. Try a simpler pattern.');
    this.name = 'PatternTimeoutError';
  }
}

/** Drizzle wraps the driver's error, so the Postgres code is on the error itself or on its `cause`. */
function isStatementTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message, cause } = error as { code?: unknown; message?: unknown; cause?: unknown };
  return code === POSTGRES_STATEMENT_TIMEOUT_CODE
    || (typeof message === 'string' && message.toLowerCase().includes('statement timeout'))
    || isStatementTimeout(cause);
}

/** Runs pattern queries with a limit on how long each may take; throws PatternTimeoutError past it. */
export async function withPatternTimeout<T>(run: (tx: typeof db) => Promise<T>): Promise<T> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('statement_timeout', ${PATTERN_TIMEOUT_MS}, true)`);
      return run(tx as unknown as typeof db);
    });
  } catch (error) {
    throw isStatementTimeout(error) ? new PatternTimeoutError() : error;
  }
}
