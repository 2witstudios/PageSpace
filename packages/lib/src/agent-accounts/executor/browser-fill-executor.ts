/**
 * `createBrowserFillExecutor` — the credential plane's half of a website login
 * (slice 4; ADR 0005 §10f). I/O only; the SSH executor's twin:
 *
 *   parse ─▶ facts (main-DB row + approval + delegation, plane describe)
 *   ─▶ canonicalize the login against the PLANE's stored sites ─▶ grant gate
 *   (verifyGrant, audience browser-worker, one-use nonce) ─▶ audited:
 *   resolve the password ─▶ TOTP codes ─▶ seal to the worker's one-time key
 *
 * The plane does not type anything: the browser worker does, on a page it
 * checks against the sites sealed in here. What leaves the plane is the
 * `SealedFill` only — web relays it and cannot open it (`fill-seal.ts`).
 *
 * The sites are the plane's stored `allowedOrigins`, never the main-DB row's:
 * a writer who added a site to the row still gets a login typed only where
 * the plane agreed. A login is `privilege`; a grant claiming a standing policy
 * for it is refused here as well as at the authority. The TOTP seed stays
 * here: only the codes for the next few steps are sealed. The audit records
 * the login's digest (the site), never the username, password or code.
 */
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { DelegationFact, Ed25519Verify, HashBytes, PresenterKeyId, VerifiedGrant } from '../grant';
import type { SecretRef, StoreAdapter, StoreIdentity, StoreLimits } from '../store/store-adapter';
import type { TenantProvisioner } from '../store/infisical-tenant-provisioner-client';
import type { AgentAccountRepository } from '../agent-account-repository';
import type { GrantGate } from '../grant-gate-executor';
import type { AuditedExecutor } from '../audit-gate-executor';
import type { FillSealKey, SealedFill } from '../password/fill-seal';
import type { TotpCode, TotpHmac } from '../password/totp';
import { parseGrant } from '../parse-grant';
import { digestRequest } from '../digest-request';
import { canonicalizeBrowserLogin } from '../password/browser-login';
import { sealFill } from '../password/fill-seal';
import { parseTotpSecret, totpWindow } from '../password/totp';
import { approvalFactFor } from './approval-fact-for';
import { expectedBindingFor, type PlaneAttestedFacts, type RunEnvelope } from './expected-binding-for';
import { sessionAgentOf } from '../password/session-agent';

/** How long a sealed login stays openable: one relay hop and a worker that is already awake. */
export const SEALED_FILL_TTL_MS = 60_000;
/** At least the current TOTP step and the next two; more for a short period, so a code outlasts the sealed login. */
export const TOTP_STEPS_SEALED = 3;

export type BrowserFillResult =
  | { readonly ok: true; readonly sealed: SealedFill; readonly expiresAt: number }
  | {
      readonly ok: false;
      readonly reason:
        /** Verified nothing, or refused the grant: the reason is in the audit, never the answer. */
        | 'refused'
        /** The vault did not hand over the login (revoked, rotated, unavailable). */
        | 'credential_unavailable'
        | 'outcome_unrecorded'
        | 'audit_unavailable';
    };

export type BrowserFillExecutorDeps = {
  readonly store: Pick<StoreAdapter, 'resolve' | 'describe'>;
  readonly provisioner: Pick<TenantProvisioner, 'identityOf'>;
  readonly accounts: Pick<AgentAccountRepository, 'find' | 'findApproval' | 'findDelegation' | 'touchLastUsed'>;
  readonly grantGate: GrantGate;
  readonly audited: AuditedExecutor;
  readonly issuerPublicKey: Uint8Array;
  readonly presenterKeyId: PresenterKeyId;
  readonly verify: Ed25519Verify;
  /** SHA3-256. */
  readonly hash: HashBytes;
  /** SHA-256 (the canonical body digest). */
  readonly sha256: HashBytes;
  readonly totpHmac: TotpHmac;
  readonly now: () => number;
  readonly rotationGraceMs: StoreLimits['rotationGraceMs'];
};

export type BrowserFillRequest = {
  /** Untrusted until verified. */
  readonly grant: unknown;
  readonly signature: string;
  readonly origin: string;
  readonly sealTo: FillSealKey;
  readonly run: RunEnvelope;
};

export type BrowserFillExecutor = { readonly execute: (input: BrowserFillRequest) => Promise<BrowserFillResult> };

const REFUSED: BrowserFillResult = { ok: false, reason: 'refused' };

export function createBrowserFillExecutor(deps: BrowserFillExecutorDeps): BrowserFillExecutor {
  const presenter = { keyId: deps.presenterKeyId, channel: 'browser-worker' as const };
  const caller = { channel: 'browser-worker' as const, presenterKeyId: deps.presenterKeyId };

  async function deny(claim: unknown, reason: Parameters<AuditedExecutor['recordDenial']>[0]['reason'], now: number): Promise<BrowserFillResult> {
    await deps.audited.recordDenial({ caller, claim: new TextEncoder().encode(JSON.stringify(claim) ?? 'null'), reason, now }).catch(() => undefined);
    return REFUSED;
  }

  async function planeFacts(row: AgentAccountRecord, identity: Omit<StoreIdentity, 'channel'>): Promise<PlaneAttestedFacts | null> {
    const described = await deps.store.describe({ ref: { tenantId: identity.tenantId, accountId: row.id as never, kind: row.kind }, identity: { ...identity, channel: 'manage' } });
    return described.ok ? { allowedOrigins: described.bindings.allowedOrigins, version: described.version, previousVersion: described.previousVersion, rotatedAt: described.rotatedAt, revokedAt: described.revokedAt } : null;
  }

  return {
    async execute({ grant: claim, signature, origin, sealTo, run }) {
      const now = deps.now();
      const parsed = parseGrant({ grant: claim });
      if (!parsed.ok) return deny(claim, 'malformed', now);
      // A login is `privilege`: no standing policy can stand in for the person's approval of it.
      if (parsed.grant.approvalId === 'policy') return deny(claim, 'approval_mismatch', now);

      const row = await deps.accounts.find(parsed.grant.accountId).catch(() => null);
      const tenant = row === null ? null : await deps.provisioner.identityOf(row.tenantId as never);
      const identityBase = row === null || tenant === null ? null : { tenantId: row.tenantId as never, identityId: tenant.identityId, blastRadius: 'tenant' as const };
      const plane = row === null || identityBase === null ? null : await planeFacts(row, identityBase);

      // The plane's stored sites, never the main-DB row's.
      // The run the login is for: the verifier below holds the grant to these same principals.
      const canonicalized = canonicalizeBrowserLogin({ origin, allowedOrigins: plane?.allowedOrigins ?? [], run: { human: run.human.userId, agentPageId: run.agentPageId, conversationId: run.conversationId }, sha256: deps.sha256 });
      if (!canonicalized.ok) return deny(claim, 'digest_mismatch', now);
      const canonical = canonicalized.canonical;

      const approvalRow = await deps.accounts.findApproval(parsed.grant.approvalId).catch(() => null);
      // Defense in depth: a login is privilege, so the approval it spends must carry the approver's step-up — checked
      // here against the stored row too, not only by the authority that signed the grant.
      if (approvalRow !== null && !approvalRow.steppedUp) return deny(claim, 'approval_mismatch', now);
      const delegation: DelegationFact =
        parsed.grant.delegationId === null ? { kind: 'none' } : ((await deps.accounts.findDelegation({ delegationId: parsed.grant.delegationId, now }).catch(() => null)) ?? { kind: 'none' });
      const verdict = await deps.grantGate.present<'browser-worker'>({
        grant: claim,
        signature,
        issuerPublicKey: deps.issuerPublicKey,
        now,
        expected: expectedBindingFor<'browser-worker'>({ run, presenter, row, plane, allowedDriveIds: parsed.grant.callerCeiling.allowedDriveIds, delegation }),
        requestDigest: digestRequest({ canonical, hash: deps.hash }),
        requestOperation: canonical.operation,
        approval: approvalFactFor({ approvalId: parsed.grant.approvalId, approval: approvalRow, policyVersion: row?.policyVersion ?? 0, policyUsage: { expired: false, limitsExceeded: false } }),
        verify: deps.verify,
        hash: deps.hash,
        rotationGraceMs: deps.rotationGraceMs,
      });
      if (!verdict.ok) return deny(claim, verdict.reason, now);
      if (row === null || identityBase === null || plane === null) return deny(claim, 'version_mismatch', now);
      const grant: VerifiedGrant<'browser-worker'> = verdict.grant;

      let sealed: SealedFill | null = null;
      const expiresAt = now + SEALED_FILL_TTL_MS;
      const audited = await deps.audited.execute({
        grant,
        canonical,
        now,
        auditResourceKeys: [],
        act: async () => {
          const ref = { tenantId: identityBase.tenantId, accountId: grant.accountId, kind: 'password' as const } satisfies SecretRef;
          const resolved = await deps.store.resolve<'browser-worker', 'password'>({ ref, version: grant.credentialVersion, grant, identity: { ...identityBase, channel: 'browser-worker' } });
          if (!resolved.ok) return { kind: 'upstream_failed', upstreamStatus: null };
          const { username, password, totpSecret } = resolved.material;
          // A stored seed is read leniently (it may predate the strict base32 rule); one that cannot be read at all is a
          // credential the plane cannot use — refused, never sealed without its codes as if the account had none.
          const totp = totpSecret === null ? null : parseTotpSecret(totpSecret, { strict: false });
          if (totp !== null && !totp.ok) return { kind: 'upstream_failed', upstreamStatus: null };
          // Enough steps to outlast the sealed login (plus the step `now` is in), never fewer than the default three.
          const steps = totp !== null && totp.ok ? Math.max(TOTP_STEPS_SEALED, Math.ceil(SEALED_FILL_TTL_MS / (totp.totp.period * 1000)) + 1) : 0;
          // From the step BEFORE now, so a browser whose clock runs up to one period behind the plane's still has a code.
          const codes: readonly TotpCode[] = totp !== null && totp.ok ? totpWindow({ totp: totp.totp, now: now - totp.totp.period * 1000, steps: steps + 1, hmac: deps.totpHmac }) : [];
          sealed = sealFill({ to: sealTo, payload: { origin: canonical.origin, allowedOrigins: [...plane.allowedOrigins], username, password, totp: codes, exp: expiresAt, forUserId: grant.human.userId, forAgent: sessionAgentOf(grant.agentPageId), accountId: grant.accountId } });
          return sealed === null ? { kind: 'upstream_failed', upstreamStatus: null } : { kind: 'executed', upstreamStatus: null };
        },
      });
      if (!audited.ok) return { ok: false, reason: 'audit_unavailable' };
      if (sealed === null) return { ok: false, reason: 'credential_unavailable' };
      // A login whose release the chain did not record is never handed out.
      if (!audited.outcomeRecorded) return { ok: false, reason: 'outcome_unrecorded' };
      await deps.accounts.touchLastUsed({ id: row.id, at: now }).catch(() => undefined);
      return { ok: true, sealed, expiresAt };
    },
  };
}
