/**
 * `createBrowserSessionExecutor` — the credential plane's half of saved sign-ins (slice 4c; ADR 0005 §10h). I/O only.
 *
 * INGEST (`sessionPut`). A browser worker sealed a captured sign-in to the plane's capture key; web relays it with the
 * new `session` account's bindings. The plane opens it (only its capture key can), checks it names this account, keeps
 * ONLY the cookies and localStorage of the account's stored sites (again — the worker already did, over the sites the
 * plane sealed into the login), bounds its life, binds it to the person and the agent whose login it came from (both
 * from the plane-sealed login, through the worker — never web's say), and stores it by an
 * ingress `put`. Web never sees the cookies.
 *
 * RESTORE (`browserRestore`). The SSH and fill executors' twin: verify a `browser-worker` grant over the restore
 * (`write/browser.session.restore`, which a standing approval may cover — then usage is reserved), canonicalize
 * against the PLANE's stored sites, audit, resolve the `session` material, and hand it out only if it is the grant's
 * human's, for the grant's agent, and not past its plane-held `notAfter`; sealed to the worker's one-time key, like a login.
 */
import type { AgentAccountRecord, TenantId } from '@pagespace/db/schema/agent-accounts';
import type { DelegationFact, Ed25519Verify, HashBytes, PresenterKeyId, VerifiedGrant } from '../grant';
import type { PlaneBindings, PlaneConsenters, PlaneScope, PutResult, SecretRef, StoreAdapter, StoreIdentity, StoreLimits } from '../store/store-adapter';
import type { TenantProvisioner } from '../store/infisical-tenant-provisioner-client';
import type { AgentAccountRepository } from '../agent-account-repository';
import type { GrantGate } from '../grant-gate-executor';
import type { AuditedExecutor } from '../audit-gate-executor';
import type { UsageLedger } from '../store/usage-ledger-repository';
import type { FillSealKey, SealedFill } from '../password/fill-seal';
import type { CaptureSealKey } from '../password/session-seal';
import type { KeyObject } from 'node:crypto';
import { parseGrant } from '../parse-grant';
import { digestRequest } from '../digest-request';
import { canonicalizeSessionRestore, MAX_SESSION_AGE_DAYS } from '../password/session-policy';
import { openSessionCapture, sealSessionRestore } from '../password/session-seal';
import { isSessionAgentFor } from '../password/session-agent';
import { filterStorageStateToSites, fromSessionMaterial, MAX_SESSION_STATE_BYTES, storageStateBytes, toSessionMaterial } from '../password/session-state';
import { approvalFactFor } from './approval-fact-for';
import { decidePolicyUsage } from './decide-policy-usage';
import { expectedBindingFor, type PlaneAttestedFacts, type RunEnvelope } from './expected-binding-for';
import type { BrowserFillResult } from './browser-fill-executor';

/** How long a sealed session stays openable: one relay hop to a worker that is already awake. */
export const SEALED_SESSION_TTL_MS = 60_000;
const MAX_SESSION_LIFETIME_MS = MAX_SESSION_AGE_DAYS * 24 * 60 * 60_000;

export type SessionIngestResult = PutResult | { readonly ok: false; readonly reason: 'capture_invalid' };

export type BrowserSessionExecutorDeps = {
  readonly store: Pick<StoreAdapter, 'put' | 'resolve' | 'describe'>;
  readonly provisioner: Pick<TenantProvisioner, 'identityOf' | 'ensureTenant'>;
  readonly accounts: Pick<AgentAccountRepository, 'find' | 'findApproval' | 'findDelegation' | 'touchLastUsed'>;
  readonly grantGate: GrantGate;
  readonly audited: AuditedExecutor;
  readonly planeScope: (ref: SecretRef) => Promise<PlaneScope | null>;
  readonly usage: UsageLedger;
  /** The plane's capture key pair (`deriveCaptureKey` over its write-digest secret). */
  readonly captureKey: { readonly key: CaptureSealKey; readonly privateKey: KeyObject };
  readonly issuerPublicKey: Uint8Array;
  readonly presenterKeyId: PresenterKeyId;
  readonly verify: Ed25519Verify;
  /** SHA3-256. */
  readonly hash: HashBytes;
  /** SHA-256 (the canonical body digest). */
  readonly sha256: HashBytes;
  readonly now: () => number;
  readonly rotationGraceMs: StoreLimits['rotationGraceMs'];
};

export type BrowserSessionExecutor = {
  readonly captureKey: () => CaptureSealKey;
  readonly ingest: (input: {
    readonly ref: SecretRef & { readonly kind: 'session' };
    readonly sealed: SealedFill;
    readonly notAfter: number;
    readonly bindings: PlaneBindings;
    readonly scope: PlaneScope;
    readonly consenters: PlaneConsenters;
  }) => Promise<SessionIngestResult>;
  readonly restore: (input: { readonly grant: unknown; readonly signature: string; readonly origin: string; readonly sealTo: FillSealKey; readonly run: RunEnvelope }) => Promise<BrowserFillResult>;
};

const REFUSED: BrowserFillResult = { ok: false, reason: 'refused' };

export function createBrowserSessionExecutor(deps: BrowserSessionExecutorDeps): BrowserSessionExecutor {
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
    captureKey: () => deps.captureKey.key,

    async ingest({ ref, sealed, notAfter, bindings, scope, consenters }) {
      const now = deps.now();
      const payload = openSessionCapture({ sealed, accountId: ref.accountId, key: deps.captureKey });
      const storedSites: unknown = (bindings as { allowedOrigins?: unknown }).allowedOrigins;
      if (payload === null || bindings.kind !== 'session' || !Array.isArray(storedSites) || !storedSites.every((site) => typeof site === 'string') || !Number.isFinite(notAfter) || notAfter <= now)
        return { ok: false, reason: 'capture_invalid' };
      // The account's stored sites, and only those the worker itself kept it to.
      const sites = bindings.allowedOrigins.filter((origin) => payload.allowedOrigins.includes(origin));
      const { state } = filterStorageStateToSites({ state: payload.state, allowedOrigins: sites });
      if (sites.length === 0 || storageStateBytes(state) > MAX_SESSION_STATE_BYTES) return { ok: false, reason: 'capture_invalid' };
      const tenant = await deps.provisioner.ensureTenant(ref.tenantId as TenantId);
      if (tenant === null) return { ok: false, reason: 'store_unavailable' };
      return deps.store.put({
        ref,
        material: { kind: 'session', material: toSessionMaterial({ state, boundUserId: payload.forUserId, boundAgent: payload.forAgent, notAfter: Math.min(notAfter, now + MAX_SESSION_LIFETIME_MS) }) },
        expectedVersion: null,
        bindings,
        scope,
        consenters,
        identity: { tenantId: ref.tenantId as TenantId, identityId: tenant.identityId, channel: 'ingress', blastRadius: 'tenant' },
      });
    },

    async restore({ grant: claim, signature, origin, sealTo, run }) {
      const now = deps.now();
      const parsed = parseGrant({ grant: claim });
      if (!parsed.ok) return deny(claim, 'malformed', now);

      const row = await deps.accounts.find(parsed.grant.accountId).catch(() => null);
      const tenant = row === null ? null : await deps.provisioner.identityOf(row.tenantId as never);
      const identityBase = row === null || tenant === null ? null : { tenantId: row.tenantId as never, identityId: tenant.identityId, blastRadius: 'tenant' as const };
      const plane = row === null || identityBase === null ? null : await planeFacts(row, identityBase);

      const canonicalized = canonicalizeSessionRestore({ origin, allowedOrigins: plane?.allowedOrigins ?? [], run: { human: run.human.userId, agentPageId: run.agentPageId, conversationId: run.conversationId }, sha256: deps.sha256 });
      if (!canonicalized.ok) return deny(claim, 'digest_mismatch', now);
      const canonical = canonicalized.canonical;

      const approvalRow = parsed.grant.approvalId === 'policy' ? null : await deps.accounts.findApproval(parsed.grant.approvalId).catch(() => null);
      const delegation: DelegationFact =
        parsed.grant.delegationId === null ? { kind: 'none' } : ((await deps.accounts.findDelegation({ delegationId: parsed.grant.delegationId, now }).catch(() => null)) ?? { kind: 'none' });
      const usageRef: SecretRef | null = row === null ? null : { tenantId: row.tenantId as never, accountId: row.id as never, kind: row.kind };
      const policyUsage =
        parsed.grant.approvalId !== 'policy' || usageRef === null
          ? { expired: false, limitsExceeded: false }
          : await Promise.all([deps.planeScope(usageRef), deps.usage.window({ ref: usageRef, now })]).then(
              ([scope, usage]) => decidePolicyUsage({ policy: scope?.approvalPolicy ?? null, usage, requestBytes: 0, now }),
              () => ({ expired: true, limitsExceeded: true }),
            );
      const verdict = await deps.grantGate.present<'browser-worker'>({
        grant: claim,
        signature,
        issuerPublicKey: deps.issuerPublicKey,
        now,
        expected: expectedBindingFor<'browser-worker'>({ run, presenter, row, plane, allowedDriveIds: parsed.grant.callerCeiling.allowedDriveIds, delegation }),
        requestDigest: digestRequest({ canonical, hash: deps.hash }),
        requestOperation: canonical.operation,
        approval: approvalFactFor({ approvalId: parsed.grant.approvalId, approval: approvalRow, policyVersion: row?.policyVersion ?? 0, policyUsage }),
        verify: deps.verify,
        hash: deps.hash,
        rotationGraceMs: deps.rotationGraceMs,
      });
      if (!verdict.ok) return deny(claim, verdict.reason, now);
      if (row === null || identityBase === null || plane === null || usageRef === null) return deny(claim, 'version_mismatch', now);
      const grant: VerifiedGrant<'browser-worker'> = verdict.grant;

      if (grant.approvalId === 'policy') {
        const scope = await deps.planeScope(usageRef).catch(() => null);
        const reserved = await deps.usage.reserve({
          ref: usageRef,
          grantId: grant.grantId,
          bytes: 0,
          now,
          admits: (usage) => {
            const decision = decidePolicyUsage({ policy: scope?.approvalPolicy ?? null, usage, requestBytes: 0, now });
            return !decision.expired && !decision.limitsExceeded;
          },
        });
        if (!reserved) return deny(claim, 'approval_mismatch', now);
      }

      let sealed: SealedFill | null = null;
      const expiresAt = now + SEALED_SESSION_TTL_MS;
      let sealedExp = expiresAt;
      try {
        const audited = await deps.audited.execute({
          grant,
          canonical,
          now,
          auditResourceKeys: [],
          act: async () => {
            const ref = { tenantId: identityBase.tenantId, accountId: grant.accountId, kind: 'session' as const } satisfies SecretRef;
            const resolved = await deps.store.resolve<'browser-worker', 'session'>({ ref, version: grant.credentialVersion, grant, identity: { ...identityBase, channel: 'browser-worker' } });
            if (!resolved.ok) return { kind: 'upstream_failed', upstreamStatus: null };
            const material = resolved.material;
            // A saved sign-in always names its login (the browser is signed out by it); anything else is not one.
            if (row.loginAccountId === null) return { kind: 'upstream_failed', upstreamStatus: null };
            const loginAccountId = row.loginAccountId;
            // Plane-attested terms, whatever the main DB or a signed grant says: this person's, this agent's, and not past its end.
            if (material.boundUserId !== grant.human.userId || !isSessionAgentFor({ agent: material.boundAgent, agentPageId: grant.agentPageId }) || (material.notAfter !== null && material.notAfter <= now))
              return { kind: 'upstream_failed', upstreamStatus: null };
            // Never openable past the saved sign-in's own end.
            sealedExp = material.notAfter === null ? expiresAt : Math.min(expiresAt, material.notAfter);
            sealed = sealSessionRestore({ to: sealTo, payload: { origin: canonical.origin, allowedOrigins: [...plane.allowedOrigins], state: fromSessionMaterial(material), exp: sealedExp, forUserId: grant.human.userId, forAgent: material.boundAgent!, signedInUntil: material.notAfter ?? sealedExp, loginAccountId } });
            return sealed === null ? { kind: 'upstream_failed', upstreamStatus: null } : { kind: 'executed', upstreamStatus: null };
          },
        });
        if (!audited.ok) return { ok: false, reason: 'audit_unavailable' };
        if (sealed === null) return { ok: false, reason: 'credential_unavailable' };
        if (!audited.outcomeRecorded) return { ok: false, reason: 'outcome_unrecorded' };
        await deps.accounts.touchLastUsed({ id: row.id, at: now }).catch(() => undefined);
        return { ok: true, sealed, expiresAt: sealedExp };
      } finally {
        if (grant.approvalId === 'policy') await deps.usage.finish({ grantId: grant.grantId, now: deps.now() });
      }
    },
  };
}
