/**
 * `createModelKeyCleanupRepository`'s queries, shape only (the Postgres behaviour is pinned in
 * model-key-cleanup-repository.integration.test.ts): a repeat record refreshes its time, and the sweep's listing pages from a
 * cursor only when it has one.
 */
import { describe, expect, it, vi } from 'vitest';
import { createModelKeyCleanupRepository } from '../model-key-cleanup-repository';

function fakeDb() {
  const calls: string[] = [];
  const where = vi.fn((condition: unknown) => {
    calls.push(`where:${condition === undefined ? 'none' : 'some'}`);
    return { orderBy: () => ({ limit: async (n: number) => (calls.push(`limit:${n}`), []) }) };
  });
  const db = {
    insert: () => ({ values: () => ({ onConflictDoUpdate: async () => void calls.push('insert:refresh-on-conflict') }) }),
    delete: () => ({ where: async () => void calls.push('delete') }),
    select: () => ({ from: () => ({ where }) }),
  };
  return { db, calls, where };
}

describe('createModelKeyCleanupRepository', () => {
  it('given a record, a clear and two listings, should insert refreshing a repeat, delete, and page from a cursor only when given one', async () => {
    const { db, calls, where } = fakeDb();
    const repo = createModelKeyCleanupRepository({ db: db as never });
    await repo.record({ accountId: 'acct_1', tenantId: 'user:u1', kind: 'api_key' });
    await repo.clear('acct_1');
    await repo.listDue({ recordedBefore: 1_000, after: null, limit: 200 });
    await repo.listDue({ recordedBefore: 1_000, after: { recordedAt: new Date(500), accountId: 'acct_0' }, limit: 200 });
    expect({ calls, listings: where.mock.calls.length }).toEqual({
      calls: ['insert:refresh-on-conflict', 'delete', 'where:some', 'limit:200', 'where:some', 'limit:200'],
      listings: 2,
    });
  });
});
