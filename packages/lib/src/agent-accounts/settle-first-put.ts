/**
 * `settleFirstPut` — the step every account creation takes once the plane committed its first put (an API key or
 * bearer token, an SSH key, Google's tokens, a website login). I/O only; its repository and plane are injected.
 *
 * A creation inserts the reference row at `credentialVersion` 0 and only then writes the vault. A revoke that lands
 * in between takes the "never committed" path (`revokeAccount`: erase, which finds nothing yet) and marks the row
 * revoked; the write then commits. Without this step the vault would keep a live credential for a revoked account
 * and the creation would report success.
 *
 * So, after recording the version, the row is read again. Still active: the account is created. Revoked, or gone
 * (its owner deleted meanwhile): what was just stored is erased, and if the erase is refused or cannot be reached the
 * ref is broker-denied (`revoke`) so nothing can resolve it; either way the creation is refused. Erasing an account
 * the person revoked never needs their consent.
 */
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { AgentAccountRepository } from './agent-account-repository';
import type { PlaneClient } from './plane-client';
import type { PlaneDeleteBody } from './executor/plane-wire';

export type SettleFirstPutDeps = {
  readonly accounts: Pick<AgentAccountRepository, 'setCredentialVersion' | 'find'>;
  readonly plane: Pick<PlaneClient, 'delete' | 'revoke'>;
};

export type SettleFirstPutResult = { readonly ok: true; readonly row: AgentAccountRecord } | { readonly ok: false; readonly reason: 'store_refused' };

export async function settleFirstPut({ accounts, plane, ref, version }: SettleFirstPutDeps & { readonly ref: PlaneDeleteBody['ref']; readonly version: number }): Promise<SettleFirstPutResult> {
  await accounts.setCredentialVersion({ id: ref.accountId, version });
  const stored = await accounts.find(ref.accountId);
  if (stored !== null && stored.status === 'active') return { ok: true, row: stored };
  const erased = await plane.delete({ ref }).catch(() => null);
  if (erased === null || (!erased.ok && erased.reason !== 'not_found')) await plane.revoke({ ref }).catch(() => undefined);
  return { ok: false, reason: 'store_refused' };
}
