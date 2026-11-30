/**
 * `createModelKeyCleanupRepository`'s queries, shape only (the Postgres behaviour is pinned in
 * model-key-cleanup-repository.integration.test.ts): a repeat record refreshes its time, and the sweep's listing pages from a
 * cursor only when it has one.
 */
import { describe, expect, it, vi } from 'vitest';
import { createModelKeyCleanupRepository } from '../model-key-cleanup-repository';

function fakeDb() {
  const calls: string[] = [];
  let openRows: unknown[] = [];
  const where = vi.fn((condition: unknown) => {
    calls.push(`where:${condition === undefined ? 'none' : 'some'}`);
    return { orderBy: () => ({ limit: async (n: number) => (calls.push(`limit:${n}`), []) }), limit: async () => openRows };
  });
  const db = {
    insert: () => ({ values: () => ({ onConflictDoUpdate: async () => void calls.push('insert:refresh-on-conflict') }) }),
    delete: () => ({ where: async () => void calls.push('delete') }),
    select: () => ({ from: () => ({ where }) }),
    update: () => ({ set: () => ({ where: async () => void calls.push('fence') }) }),
  };
  return { db, calls, where, setOpen: (rows: unknown[]) => void (openRows = rows) };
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

  it('given a fence, should update the ref; given a ref open or fenced, should admit the write only while it is open', async () => {
    const { db, calls, setOpen } = fakeDb();
    const repo = createModelKeyCleanupRepository({ db: db as never });
    await repo.fence('acct_1');
    setOpen([{ accountId: 'acct_1' }]);
    const whileOpen = await repo.admitsWrite('acct_1');
    setOpen([]);
    const fenced = await repo.admitsWrite('acct_1');
    expect({ fenceCalls: calls.filter((c) => c === 'fence').length, whileOpen, fenced }).toEqual({ fenceCalls: 1, whileOpen: true, fenced: false });
  });
});
