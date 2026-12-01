/**
 * Whether an agent can use at least one ready website login (slice 4) — the fact `browser_login`'s exposure
 * turns on (`filterToolsForLoginAccounts`). Read through the authority's own listing, so it is exactly the
 * accounts the settings screen and `list_accounts` show this person for this agent. Exposure only: the
 * authority decides again, from the row, at every login.
 */
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import type { AccountAuthority, AccountOwnerTarget } from '@pagespace/lib/agent-accounts/account-authority-executor';
import { getAccountAuthority } from './account-authority-client';

export async function hasUsableLoginAccount({
  actor,
  owner,
  allowedDriveIds = [],
  authority = getAccountAuthority(),
}: {
  readonly actor: AccessActor;
  readonly owner: AccountOwnerTarget;
  /** The caller's credential ceiling (`[]` = none): a drive-scoped token never counts an account outside its drives. */
  readonly allowedDriveIds?: readonly string[];
  readonly authority?: Pick<AccountAuthority, 'listAccounts'> | null;
}): Promise<boolean> {
  if (authority === null) return false;
  const listed = await authority.listAccounts({ actor, owner, allowedDriveIds }).catch(() => null);
  return (listed ?? []).some((account) => account.kind === 'password' && account.status === 'active' && account.ready);
}
