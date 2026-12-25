import { sql, type SQL } from '@pagespace/db/operators';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * `column` is one of `ids`, bound as ONE array parameter: an `IN` list binds one per id, and Postgres allows 65,535 in
 * a statement. For a set as large as every page of a drive.
 */
export function inIds(column: AnyPgColumn, ids: Iterable<string>): SQL {
  return sql`${column} = ANY(${sql.param([...ids])}::text[])`;
}
