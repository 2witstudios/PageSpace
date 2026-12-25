import { getMigrationDb } from '@pagespace/db/db';

type Transaction = Parameters<ReturnType<typeof getMigrationDb>['transaction']>[0];
export type ReadOnlyTx = Parameters<Transaction>[0];

/**
 * Runs `read` in one READ ONLY, REPEATABLE READ transaction: Postgres itself refuses any write in it, and every query
 * sees the same moment.
 */
export const withReadOnly = <T>(read: (tx: ReadOnlyTx) => Promise<T>): Promise<T> =>
  getMigrationDb().transaction(read, { accessMode: 'read only', isolationLevel: 'repeatable read' });
