/**
 * `decideRelayAdmission` — may this `bash` call run under the account relay at
 * all? (ADR 0012 §Admission.) Pure.
 *
 * 1. The relay exists exactly where `http_request` does: the deployment has
 *    the credential plane, and this agent's tool allowlist (null =
 *    unrestricted) includes `http_request`. Deployment modes follow by
 *    inheritance.
 * 2. Only a SINGLE-PRINCIPAL sandbox: root inside one VM is one trust domain,
 *    so a second person who can run code there could ride the open window
 *    (T6). Driveless sessions are private to their owner; a drive session is
 *    admitted only when the actor owns it AND is the drive's only member.
 *    Unknown membership is not "solo".
 * 3. Only a substrate that serves a server-opened duplex exec (a Sprite today;
 *    a local environment's bridge has no mid-run channel yet).
 * 4. One to five distinct account ids.
 */
export const RELAY_MAX_DECLARED_ACCOUNTS = 5;

export type RelaySandboxFacts = {
  readonly sessionOwnerUserId: string;
  /** Null for a driveless (global assistant / Imago) session. */
  readonly driveId: string | null;
  /** Every member of the drive, owner included; null when it could not be read or there is no drive. */
  readonly driveMemberUserIds: readonly string[] | null;
};

export type RelayAdmissionInput = {
  readonly actorUserId: string;
  readonly declaredAccountIds: readonly string[];
  readonly accountsConfigured: boolean;
  /** The agent's saved tool allowlist; null = unrestricted. */
  readonly enabledTools: readonly string[] | null;
  readonly substrateSupportsRelay: boolean;
  /** Null when the session behind the sandbox could not be resolved. */
  readonly sandbox: RelaySandboxFacts | null;
};

export type RelayAdmissionRefusal = 'relay_accounts_unavailable' | 'relay_shared_sandbox' | 'relay_unsupported_substrate' | 'relay_bad_declaration';

export type RelayAdmission = { readonly ok: true; readonly accountIds: readonly string[] } | { readonly ok: false; readonly reason: RelayAdmissionRefusal };

function isSinglePrincipal(actorUserId: string, sandbox: RelaySandboxFacts | null): boolean {
  if (sandbox === null || sandbox.sessionOwnerUserId !== actorUserId) return false;
  if (sandbox.driveId === null) return true;
  const members = sandbox.driveMemberUserIds;
  return members !== null && members.length > 0 && members.every((member) => member === actorUserId);
}

export function decideRelayAdmission(input: RelayAdmissionInput): RelayAdmission {
  const accountIds = [...new Set(input.declaredAccountIds)];
  if (accountIds.length === 0 || accountIds.length > RELAY_MAX_DECLARED_ACCOUNTS) return { ok: false, reason: 'relay_bad_declaration' };
  if (!input.accountsConfigured) return { ok: false, reason: 'relay_accounts_unavailable' };
  if (input.enabledTools !== null && !input.enabledTools.includes('http_request')) return { ok: false, reason: 'relay_accounts_unavailable' };
  if (!input.substrateSupportsRelay) return { ok: false, reason: 'relay_unsupported_substrate' };
  if (!isSinglePrincipal(input.actorUserId, input.sandbox)) return { ok: false, reason: 'relay_shared_sandbox' };
  return { ok: true, accountIds };
}

/** What the `bash` tool tells the agent when a relay is refused: the reason, and the way forward. */
export const RELAY_ADMISSION_MESSAGES: Readonly<Record<RelayAdmissionRefusal, string>> = {
  relay_accounts_unavailable: 'This agent cannot use accounts here (no http_request in this conversation), so nothing ran. Run the command without accounts.',
  relay_shared_sandbox:
    'Scripts can use accounts only in a sandbox no one else can run code in, and other people can use this one, so nothing ran. Make the calls with http_request, or run the script from your own global assistant.',
  relay_unsupported_substrate: 'Scripts cannot use accounts on this machine yet (cloud sandboxes only), so nothing ran. Make the calls with http_request.',
  relay_bad_declaration: `Name between 1 and ${RELAY_MAX_DECLARED_ACCOUNTS} account ids in accounts (list_accounts shows them).`,
};
