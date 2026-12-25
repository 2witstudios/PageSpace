/**
 * How every page search runs a pattern a person or an agent typed: on the pages it is given and their sheet rows
 * only, and for a bounded time.
 */
import { db } from '@pagespace/db/db';
import { sql, type SQL } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { inIds } from '../db/in-ids';
import { sheetCellsMatchRegex } from '../sheets/search-sql';

/** Why a pattern search has no answer: every search gives it as an empty result with this message and these steps. */
export class PatternSearchError extends Error {
  constructor(message: string, readonly nextSteps: string[]) {
    super(message);
    this.name = new.target.name;
  }
}

export class PatternTimeoutError extends PatternSearchError {
  constructor() {
    super('Regex search timed out. Try a simpler pattern.', [
      'Use a shorter or less complex regex pattern',
      'Search one drive, or only titles with searchIn=title',
    ]);
  }
}

export class BackReferenceError extends PatternSearchError {
  constructor() {
    super(String.raw`Back-references (\1 to \9, \k<name>) aren't supported in a pattern search.`, [
      'Write out the repeated text in the pattern',
      'Search for one part of the pattern, then compare the matching lines',
    ]);
  }
}

/**
 * A pattern as a person or an agent types it, as Postgres reads it: escaped punctuation, `\d`, `\w`, `\s` and the like
 * mean the same in both, and a word boundary is `\y` there (`\Y` for `\B`). Inside brackets `\b` is a backspace in
 * both. Any other escape is read as a backslash and the character. Throws BackReferenceError for a back-reference,
 * which has no bound on its cost.
 */
export function toPostgresPattern(pattern: string): string {
  let inBrackets = false;
  return pattern.replace(/\\k<|\\[\s\S]|\\$|[[\]]/g, (token) => {
    if (token === '[' || token === ']') {
      inBrackets = token === '[';
      return token;
    }
    if (!inBrackets && /^\\(?:[1-9]|k<)$/.test(token)) throw new BackReferenceError();
    if (!inBrackets && token === '\\b') return '\\y';
    if (!inBrackets && token === '\\B') return '\\Y';
    return /^\\(?:[!-/:-@[-`{-~\s]|[dDwWsSbntrvfAZ])$/.test(token) ? token : `\\${token}`;
  });
}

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

export interface PageMatchingLines {
  /** The first matching lines, numbered from 1. */
  lines: Array<{ lineNumber: number; content: string }>;
  /** How many lines match in all. */
  total: number;
}

/**
 * The lines of each page's text that match `pattern`, for pages a search has already matched. Postgres finds them, so
 * the caller's time limit covers the pattern; a pattern has no time limit in JavaScript.
 */
export async function pageLinesMatchingPattern(
  pageIds: readonly string[],
  pattern: string,
  { limit, maxChars }: { limit: number; maxChars: number },
  exec: typeof db,
): Promise<Map<string, PageMatchingLines>> {
  const byPage = new Map<string, PageMatchingLines>();
  if (pageIds.length === 0) return byPage;

  const { rows } = await exec.execute<{ pageId: string; lineNumber: number; content: string; total: number }>(sql`
    SELECT "pageId", "lineNumber"::int, content, total::int
    FROM (
      SELECT ${pages.id} AS "pageId", line.number AS "lineNumber", left(line.text, ${maxChars}::int) AS content,
        count(*) OVER (PARTITION BY ${pages.id}) AS total,
        row_number() OVER (PARTITION BY ${pages.id} ORDER BY line.number) AS rank
      FROM ${pages}
      CROSS JOIN LATERAL unnest(string_to_array(${pages.content}, E'\\n')) WITH ORDINALITY AS line(text, number)
      WHERE ${inIds(pages.id, pageIds)} AND line.text ~ ${pattern}
    ) matching
    WHERE rank <= ${limit}::int
    ORDER BY "pageId", "lineNumber"`);

  for (const { pageId, lineNumber, content, total } of rows) {
    const page = byPage.get(pageId) ?? { lines: [], total };
    page.lines.push({ lineNumber, content });
    byPage.set(pageId, page);
  }
  return byPage;
}
