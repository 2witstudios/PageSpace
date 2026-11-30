/**
 * ADR 0009: `sweepAbandonedModelKeys` erases what a model key's save left in the vault when that save never
 * finished, from the cleanup ref the save recorded before its first vault write. The plane may hold that material
 * with no metadata row (so `sweepOrphanedRefs` cannot see it), and the person and their account row may be gone.
 */
import { describe, expect, it } from 'vitest';
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { DeleteInput, DeleteResult } from '../store/store-adapter';
import type { ModelKeyCleanupRef } from '../model-key-cleanup-repository';
import { sweepAbandonedModelKeys } from '../executor/plane-orphan-sweep-worker';
import { ORPHAN_GRACE_MS } from '../executor/decide-orphaned-refs';

const NOW = 50_000_000;
const OK: DeleteResult = { ok: true, removed: true, upstream: 'not_attempted' } as DeleteResult;

const ref = (accountId: string, tenantId = 'user:u1', recordedAt = 1_000): ModelKeyCleanupRef => ({ accountId, tenantId, kind: 'api_key', recordedAt: new Date(recordedAt), fencedAt: null });
const accountRow = (id: string, credentialVersion: number) => ({ id, credentialVersion }) as unknown as AgentAccountRecord;

type Cursor = { readonly recordedAt: Date; readonly accountId: string } | null;
const pastCursor = (r: ModelKeyCleanupRef, after: Cursor) =>
  after === null || r.recordedAt.getTime() > after.recordedAt.getTime() || (r.recordedAt.getTime() === after.recordedAt.getTime() && r.accountId > after.accountId);
const onePage = (refs: ModelKeyCleanupRef[]) => async ({ after }: { after: Cursor }) => (after === null ? refs : []);
/** The per-person lock, as `createAccountChangeLock` answers: refused while `held` names the key. */
const lockOver = (held: Set<string>) => async <T>(key: string, fn: () => Promise<T>) => (held.has(key) ? ({ acquired: false } as const) : ({ acquired: true, result: await fn() } as const));

function world({ refs, rows = [], deleteAnswers = {}, tenants = ['user:u1'], held = new Set<string>() }: { refs: ModelKeyCleanupRef[]; rows?: AgentAccountRecord[]; deleteAnswers?: Record<string, DeleteResult | 'throws'>; tenants?: string[]; held?: Set<string> }) {
  const refTable = new Map(refs.map((r) => [r.accountId, r]));
  const rowTable = new Map(rows.map((r) => [r.id, r]));
  const listed: unknown[] = [];
  const deleted: DeleteInput[] = [];
  /** The order of the sweep's fence and delete, per account. */
  const steps: string[] = [];
  const cleanupRefs = {
    fence: async (accountId: string) => {
      steps.push(`fence:${accountId}`);
      const r = refTable.get(accountId);
      if (r !== undefined && r.fencedAt === null) refTable.set(accountId, { ...r, fencedAt: new Date(NOW) });
    },
    // Like the real query: oldest first, after the cursor, one page at a time.
    listDue: async (input: { recordedBefore: number; after: Cursor; limit: number }) => {
      listed.push(input);
      return [...refTable.values()]
        .filter((r) => pastCursor(r, input.after))
        .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime() || (a.accountId < b.accountId ? -1 : 1))
        .slice(0, input.limit);
    },
    clear: async (accountId: string) => void refTable.delete(accountId),
  };
  const accounts = {
    find: async (id: string) => rowTable.get(id) ?? null,
    remove: async (id: string) => void rowTable.delete(id),
  };
  const provisioner = {
    identityOf: async (tenantId: string) => (tenants.includes(tenantId) ? ({ identityId: `identity_${tenantId}` } as never) : null),
  };
  const store = {
    delete: async (input: DeleteInput): Promise<DeleteResult> => {
      deleted.push(input);
      steps.push(`delete:${input.ref.accountId}`);
      const answer = deleteAnswers[input.ref.accountId] ?? OK;
      if (answer === 'throws') throw new Error('plane down');
      return answer;
    },
  };
  const sweep = () => sweepAbandonedModelKeys({ cleanupRefs, accounts, provisioner, store, lockModelKey: lockOver(held), now: () => NOW });
  return { refTable, rowTable, listed, deleted, steps, held, sweep, answer: (id: string, result: DeleteResult | 'throws') => void (deleteAnswers[id] = result) };
}

describe('sweepAbandonedModelKeys', () => {
  it('given a save whose owner was deleted before its write was confirmed (no account row left), should still delete the material and then the ref', async () => {
    const w = world({ refs: [ref('acct_1')] });
    const result = await w.sweep();
    expect({
      result,
      listed: w.listed,
      deleted: w.deleted.map((d) => ({ ref: d.ref, channel: d.identity.channel, identityId: d.identity.identityId })),
      refs: [...w.refTable.keys()],
    }).toEqual({
      result: { scanned: 1, erased: 1, failed: 0 },
      listed: [{ recordedBefore: NOW - ORPHAN_GRACE_MS, after: null, limit: 200 }],
      deleted: [{ ref: { tenantId: 'user:u1', accountId: 'acct_1', kind: 'api_key' }, channel: 'manage', identityId: 'identity_user:u1' }],
      refs: [],
    });
  });

  it('given a ref to settle, should fence it before the delete, and keep it fenced while the delete cannot be done', async () => {
    const w = world({ refs: [ref('acct_1')], deleteAnswers: { acct_1: { ok: false, reason: 'store_unavailable' } as DeleteResult } });
    await w.sweep();
    expect({ steps: w.steps, fenced: w.refTable.get('acct_1')?.fencedAt !== null }).toEqual({ steps: ['fence:acct_1', 'delete:acct_1'], fenced: true });
  });

  it('given a write still in flight from a crashed save, should never let it land after the sweep: fenced before the delete, refused at the plane', async () => {
    // A stand-in for the plane: one writer lock per account, a first write admitted only while the ref is open
    // (checked under that lock, as store-adapter-infisical does), and the sweep's delete under the same lock.
    const w = world({ refs: [ref('acct_1')] });
    const vault = new Set<string>();
    const delayedWrite = async () => {
      const open = w.refTable.has('acct_1') && w.refTable.get('acct_1')!.fencedAt === null;
      if (!open) return 'fenced';
      vault.add('acct_1');
      return 'written';
    };
    const result = await w.sweep();
    const late = await delayedWrite();
    expect({ result, late, vault: [...vault], refs: [...w.refTable.keys()] }).toEqual({ result: { scanned: 1, erased: 1, failed: 0 }, late: 'fenced', vault: [], refs: [] });
  });

  it('given a write holding the plane\'s writer lock when the sweep fences, should keep the ref (the delete is refused as busy) and erase what the write left on the next pass', async () => {
    const w = world({ refs: [ref('acct_1')], deleteAnswers: { acct_1: { ok: false, reason: 'store_unavailable' } as DeleteResult } });
    const first = await w.sweep();
    const keptFenced = w.refTable.get('acct_1')?.fencedAt !== null;
    w.answer('acct_1', OK);
    const second = await w.sweep();
    expect({ first, keptFenced, second, refs: [...w.refTable.keys()] }).toEqual({ first: { scanned: 1, erased: 0, failed: 1 }, keptFenced: true, second: { scanned: 1, erased: 1, failed: 0 }, refs: [] });
  });

  it('given the fence failing to be written, should not delete and keep the ref', async () => {
    const result = await sweepAbandonedModelKeys({
      cleanupRefs: { listDue: onePage([ref('acct_1')]), clear: async () => undefined, fence: async () => Promise.reject(new Error('db down')) },
      accounts: { find: async () => null, remove: async () => undefined },
      provisioner: { identityOf: async () => ({ identityId: 'identity_user:u1' }) as never },
      store: { delete: async () => Promise.reject(new Error('must not delete unfenced')) },
      lockModelKey: lockOver(new Set()),
      now: () => NOW,
    });
    expect(result).toEqual({ scanned: 1, erased: 0, failed: 1 });
  });

  it('given a save stranded before activation (its row still at credentialVersion 0), should delete the material, the row and the ref', async () => {
    const w = world({ refs: [ref('acct_1')], rows: [accountRow('acct_1', 0)] });
    expect([await w.sweep(), w.deleted.length, [...w.rowTable.keys()], [...w.refTable.keys()]]).toEqual([{ scanned: 1, erased: 1, failed: 0 }, 1, [], []]);
  });

  it('given a ref left behind by a key that was activated, should drop only the ref and never touch the key', async () => {
    const w = world({ refs: [ref('acct_1')], rows: [accountRow('acct_1', 1)] });
    expect([await w.sweep(), w.deleted.length, [...w.rowTable.keys()], [...w.refTable.keys()]]).toEqual([{ scanned: 1, erased: 1, failed: 0 }, 0, ['acct_1'], []]);
  });

  it('given a delete the plane cannot do this run, should keep the ref and erase it on a later run', async () => {
    const w = world({ refs: [ref('acct_1')], deleteAnswers: { acct_1: { ok: false, reason: 'store_unavailable' } as DeleteResult } });
    const first = await w.sweep();
    const keptAfterFirst = [...w.refTable.keys()];
    w.answer('acct_1', 'throws');
    const second = await w.sweep();
    w.answer('acct_1', OK);
    const third = await w.sweep();
    expect({ first, keptAfterFirst, second, third, refs: [...w.refTable.keys()] }).toEqual({
      first: { scanned: 1, erased: 0, failed: 1 },
      keptAfterFirst: ['acct_1'],
      second: { scanned: 1, erased: 0, failed: 1 },
      third: { scanned: 1, erased: 1, failed: 0 },
      refs: [],
    });
  });

  it('given a full first page of refs that keep failing, should still reach and erase the ref after them', async () => {
    const stuck = Array.from({ length: 200 }, (_, i) => ref(`stuck_${String(i).padStart(3, '0')}`, 'user:gone', 1_000));
    const w = world({ refs: [...stuck, ref('acct_later', 'user:u1', 2_000)] });
    const result = await w.sweep();
    expect({ result, later: w.refTable.has('acct_later'), stuckKept: stuck.every((r) => w.refTable.has(r.accountId)), pages: w.listed.length }).toEqual({
      result: { scanned: 201, erased: 1, failed: 200 },
      later: false,
      stuckKept: true,
      pages: 2,
    });
  });

  it('given a save still running for that person (stalled past the grace period, its write not yet sent), should leave the ref alone until the save lets go of the person\'s lock', async () => {
    const w = world({ refs: [ref('acct_1', 'user:u1')], held: new Set(['model-key:user:u1']) });
    const whileSaving = await w.sweep();
    const untouched = { deleted: w.deleted.length, refs: [...w.refTable.keys()] };
    w.held.clear();
    const afterwards = await w.sweep();
    expect({ whileSaving, untouched, afterwards, refs: [...w.refTable.keys()] }).toEqual({
      whileSaving: { scanned: 1, erased: 0, failed: 1 },
      untouched: { deleted: 0, refs: ['acct_1'] },
      afterwards: { scanned: 1, erased: 1, failed: 0 },
      refs: [],
    });
  });

  it('given a ref whose tenant is not a person\'s, or a lock that cannot be taken, should keep it', async () => {
    const odd = world({ refs: [ref('acct_1', 'drive:d1')], tenants: ['drive:d1'] });
    const lockDown = await sweepAbandonedModelKeys({
      cleanupRefs: { listDue: onePage([ref('acct_2')]), clear: async () => undefined, fence: async () => undefined },
      accounts: { find: async () => null, remove: async () => undefined },
      provisioner: { identityOf: async () => ({ identityId: 'identity_user:u1' }) as never },
      store: { delete: async () => OK },
      lockModelKey: async () => Promise.reject(new Error('lock pool down')),
      now: () => NOW,
    });
    expect({ odd: await odd.sweep(), oddDeleted: odd.deleted.length, lockDown }).toEqual({
      odd: { scanned: 1, erased: 0, failed: 1 },
      oddDeleted: 0,
      lockDown: { scanned: 1, erased: 0, failed: 1 },
    });
  });

  it('given material the vault no longer holds, should drop the ref', async () => {
    const w = world({ refs: [ref('acct_1')], deleteAnswers: { acct_1: { ok: false, reason: 'not_found' } as DeleteResult } });
    expect([await w.sweep(), [...w.refTable.keys()]]).toEqual([{ scanned: 1, erased: 1, failed: 0 }, []]);
  });

  it('given a tenant the plane cannot resolve, should touch nothing and keep the ref for the next run', async () => {
    const w = world({ refs: [ref('acct_1', 'user:gone')] });
    expect([await w.sweep(), w.deleted.length, [...w.refTable.keys()]]).toEqual([{ scanned: 1, erased: 0, failed: 1 }, 0, ['acct_1']]);
  });

  it('given the account row unreadable, its removal failing, or the ref not clearing, should report it failed for the next run', async () => {
    const base = { provisioner: { identityOf: async () => ({ identityId: 'identity_user:u1' }) as never }, store: { delete: async () => OK }, lockModelKey: lockOver(new Set()), now: () => NOW };
    const unreadable = await sweepAbandonedModelKeys({ ...base, cleanupRefs: { listDue: onePage([ref('acct_1')]), clear: async () => undefined, fence: async () => undefined }, accounts: { find: async () => Promise.reject(new Error('db down')), remove: async () => undefined } });
    const unremovable = await sweepAbandonedModelKeys({ ...base, cleanupRefs: { listDue: onePage([ref('acct_1')]), clear: async () => undefined, fence: async () => undefined }, accounts: { find: async () => accountRow('acct_1', 0), remove: async () => Promise.reject(new Error('db down')) } });
    const uncleared = await sweepAbandonedModelKeys({ ...base, cleanupRefs: { listDue: onePage([ref('acct_1')]), clear: async () => Promise.reject(new Error('db down')), fence: async () => undefined }, accounts: { find: async () => null, remove: async () => undefined } });
    const failed = { scanned: 1, erased: 0, failed: 1 };
    expect([unreadable, unremovable, uncleared]).toEqual([failed, failed, failed]);
  });

  it('given the listing failing, should report it and not throw', async () => {
    const result = await sweepAbandonedModelKeys({
      cleanupRefs: { listDue: async () => Promise.reject(new Error('db down')), clear: async () => undefined, fence: async () => undefined },
      accounts: { find: async () => null, remove: async () => undefined },
      provisioner: { identityOf: async () => null },
      store: { delete: async () => OK },
      lockModelKey: lockOver(new Set()),
      now: () => NOW,
    });
    expect(result).toEqual({ scanned: 0, erased: 0, failed: 1 });
  });
});
