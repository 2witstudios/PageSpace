/**
 * `settleFirstPut` — the step every account creation takes once its first put committed (API key, bearer, SSH,
 * Google, website login). An account revoked while that put was in flight found nothing in the vault to erase, so
 * the creation must erase what it just stored: no credential outlives its account's revocation.
 */
import { describe, it, expect } from 'vitest';
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import { settleFirstPut, type SettleFirstPutDeps } from '../settle-first-put';

const REF = { tenantId: 'drive:d1', accountId: 'acct_1', kind: 'api_key' as const };

function harness({ status = 'active', removed = false, deleteAnswer = { ok: true } as unknown }: { readonly status?: AgentAccountRecord['status']; readonly removed?: boolean; readonly deleteAnswer?: unknown } = {}) {
  const calls: string[] = [];
  let version = 0;
  const deps: SettleFirstPutDeps = {
    accounts: {
      setCredentialVersion: async ({ version: next }) => {
        calls.push(`setCredentialVersion:${next}`);
        version = next;
        return true;
      },
      find: async () => (removed ? null : ({ id: REF.accountId, status, credentialVersion: version } as unknown as AgentAccountRecord)),
      markErasePending: async () => {
        calls.push('markErasePending');
      },
    },
    plane: {
      delete: async () => {
        calls.push('delete');
        if (deleteAnswer instanceof Error) throw deleteAnswer;
        return deleteAnswer as never;
      },
      revoke: async () => {
        calls.push('revoke');
        return { ok: true } as never;
      },
    },
  };
  return { deps, calls };
}

describe('settleFirstPut', () => {
  it('given a row still active, should record the version and hand back the stored row, touching nothing in the vault', async () => {
    const { deps, calls } = harness();
    const settled = await settleFirstPut({ ...deps, ref: REF, version: 1, now: () => 5 });
    expect({ ok: settled.ok, row: settled.ok ? settled.row.credentialVersion : null, calls }).toEqual({ ok: true, row: 1, calls: ['setCredentialVersion:1'] });
  });

  it('given a row revoked while the put was in flight, should erase the material and refuse', async () => {
    const { deps, calls } = harness({ status: 'revoked' });
    expect({ settled: await settleFirstPut({ ...deps, ref: REF, version: 1, now: () => 5 }), calls }).toEqual({ settled: { ok: false, reason: 'store_refused' }, calls: ['setCredentialVersion:1', 'delete'] });
  });

  it('given a row removed (its owner deleted) while the put was in flight, should erase the material and refuse', async () => {
    const { deps, calls } = harness({ removed: true });
    expect({ settled: await settleFirstPut({ ...deps, ref: REF, version: 1, now: () => 5 }), calls }).toEqual({ settled: { ok: false, reason: 'store_refused' }, calls: ['setCredentialVersion:1', 'delete'] });
  });

  it('given an erase that fails or cannot be reached, should broker-deny the ref at once and leave the erase durably pending for the sweep', async () => {
    const refused = harness({ status: 'revoked', deleteAnswer: { ok: false, reason: 'store_unavailable' } });
    const unreachable = harness({ status: 'revoked', deleteAnswer: new Error('ECONNRESET') });
    const actual = [await settleFirstPut({ ...refused.deps, ref: REF, version: 1, now: () => 5 }), refused.calls, await settleFirstPut({ ...unreachable.deps, ref: REF, version: 1, now: () => 5 }), unreachable.calls];
    expect(actual).toEqual([{ ok: false, reason: 'store_refused' }, ['setCredentialVersion:1', 'delete', 'revoke', 'markErasePending'], { ok: false, reason: 'store_refused' }, ['setCredentialVersion:1', 'delete', 'revoke', 'markErasePending']]);
  });

  it('given a row already gone and an erase that fails, should not try to mark a row that does not exist (the sweep reaps refs without rows)', async () => {
    const { deps, calls } = harness({ removed: true, deleteAnswer: { ok: false, reason: 'store_unavailable' } });
    await settleFirstPut({ ...deps, ref: REF, version: 1, now: () => 5 });
    expect(calls).toEqual(['setCredentialVersion:1', 'delete', 'revoke']);
  });

  it('given an erase that finds nothing (already gone), should not need the revoke fallback', async () => {
    const { deps, calls } = harness({ status: 'revoked', deleteAnswer: { ok: false, reason: 'not_found' } });
    await settleFirstPut({ ...deps, ref: REF, version: 1, now: () => 5 });
    expect(calls).toEqual(['setCredentialVersion:1', 'delete']);
  });
});
