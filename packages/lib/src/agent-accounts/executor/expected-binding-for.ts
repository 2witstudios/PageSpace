/**
 * `expectedBindingFor` — the facts the HTTP executor hands `verifyGrant`
 * (ADR 0004 §2.1 "What the verifier compares against"; L2·G2). Pure.
 *
 * Three sources, each used only for what it can attest:
 * - the RUN envelope: the principals of the run being served (human, agent
 *   page, conversation, run). The web process builds it from the same run it
 *   asked a grant for, so today this comparison is an integrity check on the
 *   web's own request, not an independent control (review LOW-1); it becomes
 *   one when the plane can observe runs itself;
 * - the MAIN-DB row: status, drive, current policy version — facts compared
 *   against the signed grant, never plane state;
 * - the PLANE's record: current and previous credential version, rotation
 *   time, revocation — plane-attested (G1c R3/M7). A revocation the plane
 *   records makes the account `revoked` whatever the main-DB row says.
 * - the DELEGATION row a grant names (unattended runs): read from the main DB
 *   by the grant's own `delegationId`, so the verifier's F7 compares the
 *   signed ids against the stored row, its expiry and its revocation.
 * An account missing from either side is an `UnknownAccountBinding`.
 * The ceiling is evaluated over the grant's OWN signed `allowedDriveIds`.
 */
import type { AgentAccountRecord, CredentialVersion, PolicyVersion, TenantId } from '@pagespace/db/schema/agent-accounts';
import type { AccountId } from '@pagespace/db/schema/agent-accounts';
import type { AgentPageId, ConversationId, DelegationFact, DriveId, ExpectedBinding, GrantHuman, GrantPresenter, RunId } from '../grant';
import { isDriveWithinCredentialScope } from '../../agent-workspaces/credential-scope';

export type RunEnvelope = {
  readonly human: GrantHuman;
  readonly agentPageId: AgentPageId | null;
  readonly conversationId: ConversationId;
  readonly runId: RunId;
};

export type PlaneAttestedFacts = {
  /**
   * The origins in the PLANE's stored bindings — the only pin the executor sends to. The main-DB row's
   * `allowedOrigins` is never consulted for the destination: a writer who widened it could otherwise
   * aim a grant signed over the original bindings at an origin the plane never agreed to (review HIGH-1).
   */
  readonly allowedOrigins: readonly string[];
  readonly version: CredentialVersion;
  readonly previousVersion: CredentialVersion | null;
  readonly rotatedAt: number | null;
  readonly revokedAt: number | null;
};

/** The executors whose grants this binding is built for. */
export type BoundExecutor = 'http-executor' | 'ssh-executor' | 'browser-worker' | 'inference-executor';

export function expectedBindingFor<C extends BoundExecutor = 'http-executor'>({
  run,
  presenter,
  row,
  plane,
  allowedDriveIds,
  delegation,
}: {
  readonly run: RunEnvelope;
  readonly presenter: GrantPresenter & { readonly channel: C };
  readonly row: Pick<AgentAccountRecord, 'id' | 'kind' | 'status' | 'ownerDriveId' | 'tenantId' | 'policyVersion'> | null;
  readonly plane: PlaneAttestedFacts | null;
  readonly allowedDriveIds: readonly string[];
  /** The delegation row the grant named, as a fact; `none` when it names none or the row is gone. */
  readonly delegation: DelegationFact;
}): ExpectedBinding<C> {
  const accountDriveId = (row?.ownerDriveId ?? null) as DriveId | null;
  const runBinding = {
    aud: presenter.channel,
    presenter,
    human: run.human,
    agentPageId: run.agentPageId,
    conversationId: run.conversationId,
    runId: run.runId,
    tenantId: (row?.tenantId ?? '') as TenantId,
    delegation: run.human.sessionId !== null ? ({ kind: 'live_session' } as const) : delegation,
    sandbox: null,
    ceilingAdmitsAccount: isDriveWithinCredentialScope(allowedDriveIds, accountDriveId),
  };
  if (row === null || plane === null) {
    return {
      ...runBinding,
      accountId: null,
      accountKind: null,
      accountStatus: null,
      accountDriveId: null,
      currentCredentialVersion: null,
      previousCredentialVersion: null,
      rotatedAt: null,
      currentPolicyVersion: null,
    };
  }
  return {
    ...runBinding,
    accountId: row.id as AccountId,
    accountKind: row.kind,
    accountStatus: plane.revokedAt !== null ? 'revoked' : row.status,
    accountDriveId,
    currentCredentialVersion: plane.version,
    previousCredentialVersion: plane.previousVersion,
    rotatedAt: plane.rotatedAt,
    currentPolicyVersion: row.policyVersion as PolicyVersion,
  };
}
