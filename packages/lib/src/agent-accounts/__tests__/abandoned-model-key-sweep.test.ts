/**
 * ADR 0009: `sweepAbandonedModelKeys` erases the material of a model key whose save gave up without the plane
 * confirming its write, with no further action from the person. The plane may hold that material with no metadata
 * row, so `sweepOrphanedRefs` cannot see it; the never-activated account row is what finds it.
 */
import { describe, expect, it } from 'vitest';
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { DeleteInput, DeleteResult } from '../store/store-adapter';
import { sweepAbandonedModelKeys } from '../executor/plane-orphan-sweep-worker';
import { ORPHAN_GRACE_MS } from '../executor/decide-orphaned-refs';
import { MODEL_KEY_PROVIDER_SLUG } from '../inference/model-key';

const NOW = 50_000_000;

const row = (id: string, tenantId = 'tenant_1', createdAt = 1_000) => ({ id, tenantId, kind: 'api_key', createdAt: new Date(createdAt) }) as unknown as AgentAccountRecord;

type Cursor = { readonly createdAt: Date; readonly id: string } | null;
const pastCursor = (r: AgentAccountRecord, after: Cursor) =>
  after === null || r.createdAt.getTime() > after.createdAt.getTime() || (r.createdAt.getTime() === after.createdAt.getTime() && r.id > after.id);

function world({ rows, deleteAnswers = {}, tenants = ['tenant_1'] }: { rows: AgentAccountRecord[]; deleteAnswers?: Record<string, DeleteResult | 'throws'>; tenants?: string[] }) {
  const table = new Map(rows.map((r) => [r.id, r]));
  const listed: unknown[] = [];
  const deleted: DeleteInput[] = [];
  const accounts = {
    // Like the real query: oldest first, after the cursor, one page at a time.
    listUnactivated: async (input: { providerSlug: string; createdBefore: number; after: Cursor; limit: number }) => {
      listed.push(input);
      return [...table.values()]
        .filter((r) => pastCursor(r, input.after))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
        .slice(0, input.limit);
    },
    remove: async (id: string) => void table.delete(id),
  };
  const provisioner = {
    identityOf: async (tenantId: string) => (tenants.includes(tenantId) ? ({ identityId: `identity_${tenantId}` } as never) : null),
  };
  const store = {
    delete: async (input: DeleteInput): Promise<DeleteResult> => {
      deleted.push(input);
      const answer = deleteAnswers[input.ref.accountId] ?? ({ ok: true, removed: true, upstream: 'not_attempted' } as DeleteResult);
      if (answer === 'throws') throw new Error('plane down');
      return answer;
    },
  };
  const sweep = () => sweepAbandonedModelKeys({ accounts, provisioner, store, now: () => NOW });
  return { table, listed, deleted, sweep, answer: (id: string, result: DeleteResult | 'throws') => void (deleteAnswers[id] = result) };
}

describe('sweepAbandonedModelKeys', () => {
  it('given a model key a save abandoned past the grace period, should delete its material and then its row, without the person doing anything', async () => {
    const w = world({ rows: [row('acct_1')] });
    const result = await w.sweep();
    expect({
      result,
      listed: w.listed,
      deleted: w.deleted.map((d) => ({ ref: d.ref, channel: d.identity.channel, identityId: d.identity.identityId })),
      rows: [...w.table.keys()],
    }).toEqual({
      result: { scanned: 1, erased: 1, failed: 0 },
      listed: [{ providerSlug: MODEL_KEY_PROVIDER_SLUG, createdBefore: NOW - ORPHAN_GRACE_MS, after: null, limit: 200 }],
      deleted: [{ ref: { tenantId: 'tenant_1', accountId: 'acct_1', kind: 'api_key' }, channel: 'manage', identityId: 'identity_tenant_1' }],
      rows: [],
    });
  });

  it('given a delete the plane cannot do this run, should keep the row and erase it on a later run', async () => {
    const w = world({ rows: [row('acct_1')], deleteAnswers: { acct_1: { ok: false, reason: 'store_unavailable' } as DeleteResult } });
    const first = await w.sweep();
    const keptAfterFirst = [...w.table.keys()];
    w.answer('acct_1', 'throws');
    const second = await w.sweep();
    w.answer('acct_1', { ok: true, removed: true, upstream: 'not_attempted' } as DeleteResult);
    const third = await w.sweep();
    expect({ first, keptAfterFirst, second, third, rows: [...w.table.keys()] }).toEqual({
      first: { scanned: 1, erased: 0, failed: 1 },
      keptAfterFirst: ['acct_1'],
      second: { scanned: 1, erased: 0, failed: 1 },
      third: { scanned: 1, erased: 1, failed: 0 },
      rows: [],
    });
  });

  it('given a full first page of rows that keep failing, should still reach and erase the row after them', async () => {
    const stuck = Array.from({ length: 200 }, (_, i) => row(`stuck_${String(i).padStart(3, '0')}`, 'tenant_gone', 1_000));
    const w = world({ rows: [...stuck, row('acct_later', 'tenant_1', 2_000)] });
    const result = await w.sweep();
    expect({ result, later: w.table.has('acct_later'), stuckKept: stuck.every((r) => w.table.has(r.id)), pages: w.listed.length }).toEqual({
      result: { scanned: 201, erased: 1, failed: 200 },
      later: false,
      stuckKept: true,
      pages: 2,
    });
  });

  it('given material the vault no longer holds, should remove the row', async () => {
    const w = world({ rows: [row('acct_1')], deleteAnswers: { acct_1: { ok: false, reason: 'not_found' } as DeleteResult } });
    expect([await w.sweep(), [...w.table.keys()]]).toEqual([{ scanned: 1, erased: 1, failed: 0 }, []]);
  });

  it('given a tenant the plane cannot resolve, should touch nothing and keep the row for the next run', async () => {
    const w = world({ rows: [row('acct_1', 'tenant_gone')] });
    expect([await w.sweep(), w.deleted.length, [...w.table.keys()]]).toEqual([{ scanned: 1, erased: 0, failed: 1 }, 0, ['acct_1']]);
  });

  it('given the row removal failing after the material was deleted, should count it failed so the next run finishes it', async () => {
    const result = await sweepAbandonedModelKeys({
      accounts: { listUnactivated: async ({ after }) => (after === null ? [row('acct_1')] : []), remove: async () => Promise.reject(new Error('db down')) },
      provisioner: { identityOf: async () => ({ identityId: 'identity_tenant_1' }) as never },
      store: { delete: async () => ({ ok: true, removed: true, upstream: 'not_attempted' }) as DeleteResult },
      now: () => NOW,
    });
    expect(result).toEqual({ scanned: 1, erased: 0, failed: 1 });
  });

  it('given the listing failing, should report it and not throw', async () => {
    const result = await sweepAbandonedModelKeys({
      accounts: { listUnactivated: async () => Promise.reject(new Error('db down')), remove: async () => undefined },
      provisioner: { identityOf: async () => null },
      store: { delete: async () => ({ ok: true, removed: true, upstream: 'not_attempted' }) as DeleteResult },
      now: () => NOW,
    });
    expect(result).toEqual({ scanned: 0, erased: 0, failed: 1 });
  });
});
