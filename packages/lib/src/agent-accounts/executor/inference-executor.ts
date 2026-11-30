/**
 * `createInferenceExecutor` — the credential plane's inference executor (ADR 0009). I/O only; the SSH
 * executor's twin, for one streamed model call on a person's own model key:
 *
 *   parse ─▶ facts (main-DB row + delegation, plane describe) ─▶ canonicalize the exact body against the
 *   PLANE's pinned origin ─▶ grant gate (verifyGrant, audience inference-executor, one-use nonce) ─▶ policy
 *   usage reserve ─▶ audited execution: resolve the key ─▶ pinned HTTPS stream to openrouter.ai ─▶ scrub
 *   the key from every byte ─▶ record the outcome when the stream ends
 *
 * `execute` resolves as soon as the upstream answered (or the call was refused), so the response can be
 * piped while the audit's outcome row waits for the end of the stream. The key exists only inside `act`,
 * for one request, and is scrubbed from the released stream in both its raw and `Bearer` forms.
 */
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { DelegationFact, Ed25519Verify, HashBytes, PresenterKeyId, VerifiedGrant } from '../grant';
import type { PlaneScope, SecretRef, StoreAdapter, StoreIdentity, StoreLimits } from '../store/store-adapter';
import type { UsageLedger } from '../store/usage-ledger-repository';
import type { TenantProvisioner } from '../store/infisical-tenant-provisioner-client';
import type { AgentAccountRepository } from '../agent-account-repository';
import type { GrantGate } from '../grant-gate-executor';
import type { AuditedExecutor, AuditedExecution, OperationOutcome } from '../audit-gate-executor';
import type { PinnedHttpsStreamClient } from './pinned-https-stream';
import type { PlaneInferenceRefusal } from './plane-wire';
import { parseGrant } from '../parse-grant';
import { digestRequest } from '../digest-request';
import { canonicalizeInferenceRequest, INFERENCE_ORIGIN, INFERENCE_URL, isModelKeyAccount, KEY_INFO_URL, type InferenceCall } from '../inference/model-key';
import { createStreamScrubber } from '../inference/stream-scrubber';
import { decidePolicyUsage } from './decide-policy-usage';
import { approvalFactFor } from './approval-fact-for';
import { expectedBindingFor, type PlaneAttestedFacts, type RunEnvelope } from './expected-binding-for';

export type InferenceExecutorDeps = {
  readonly store: Pick<StoreAdapter, 'resolve' | 'describe'>;
  readonly provisioner: Pick<TenantProvisioner, 'identityOf'>;
  readonly accounts: Pick<AgentAccountRepository, 'find' | 'findApproval' | 'findDelegation' | 'touchLastUsed'>;
  readonly grantGate: GrantGate;
  readonly audited: AuditedExecutor;
  readonly network: PinnedHttpsStreamClient;
  readonly planeScope: (ref: SecretRef) => Promise<PlaneScope | null>;
  readonly usage: UsageLedger;
  readonly issuerPublicKey: Uint8Array;
  readonly presenterKeyId: PresenterKeyId;
  readonly verify: Ed25519Verify;
  /** SHA3-256. */
  readonly hash: HashBytes;
  /** SHA-256 (the canonical body digest). */
  readonly sha256: HashBytes;
  readonly now: () => number;
  readonly rotationGraceMs: StoreLimits['rotationGraceMs'];
  /** Tests only: the port OpenRouter's pinned hostname is reached on (the hostname, path and TLS name never change). */
  readonly upstreamPort?: number;
};

export type InferenceRequest = {
  /** Untrusted until verified. */
  readonly grant: unknown;
  readonly signature: string;
  /** The exact chat-completions body text ('' for the key check). */
  readonly body: string;
  /** Default `chat`. */
  readonly call?: InferenceCall;
  readonly run: RunEnvelope;
  /** The caller went away: nothing is sent if it has not been yet, and a started exchange is cut. */
  readonly signal?: AbortSignal;
};

export type InferenceStarted = {
  readonly ok: true;
  /** OpenRouter's own status: a 401/402/429 streams back as OpenRouter wrote it (scrubbed). */
  readonly status: number;
  readonly contentType: string;
  readonly body: AsyncIterable<Uint8Array>;
  /** Stop the upstream exchange (the caller went away). */
  readonly cancel: () => void;
  /** Settles once the outcome row is written (or could not be). */
  readonly finished: Promise<void>;
};

export type InferenceResult = InferenceStarted | PlaneInferenceRefusal;

export type InferenceExecutor = { readonly execute: (input: InferenceRequest) => Promise<InferenceResult> };

const REFUSED: PlaneInferenceRefusal = { ok: false, reason: 'refused' };
/**
 * The content type a caller may see: a FIXED value chosen by the upstream's media type, never the upstream's own
 * header — its parameters (`text/event-stream; token=…`) are not scrubbed and could carry the key.
 */
export function releasedContentType(upstream: string): 'text/event-stream' | 'application/json' | 'application/octet-stream' {
  const media = (upstream.split(';')[0] ?? '').trim().toLowerCase();
  if (media === 'text/event-stream') return 'text/event-stream';
  if (media === 'application/json') return 'application/json';
  return 'application/octet-stream';
}

export function createInferenceExecutor(deps: InferenceExecutorDeps): InferenceExecutor {
  const presenter = { keyId: deps.presenterKeyId, channel: 'inference-executor' as const };
  const caller = { channel: 'inference-executor' as const, presenterKeyId: deps.presenterKeyId };

  async function deny(claim: unknown, reason: Parameters<AuditedExecutor['recordDenial']>[0]['reason'], now: number, refusal: PlaneInferenceRefusal = REFUSED): Promise<PlaneInferenceRefusal> {
    await deps.audited.recordDenial({ caller, claim: new TextEncoder().encode(JSON.stringify(claim) ?? 'null'), reason, now }).catch(() => undefined);
    return refusal;
  }

  async function planeFacts(row: AgentAccountRecord, identity: Omit<StoreIdentity, 'channel'>): Promise<PlaneAttestedFacts | null> {
    const described = await deps.store.describe({ ref: { tenantId: identity.tenantId, accountId: row.id as never, kind: row.kind }, identity: { ...identity, channel: 'manage' } });
    return described.ok ? { allowedOrigins: described.bindings.allowedOrigins, version: described.version, previousVersion: described.previousVersion, rotatedAt: described.rotatedAt, revokedAt: described.revokedAt } : null;
  }

  return {
    async execute({ grant: claim, signature, body, run, call = 'chat', signal }) {
      const now = deps.now();
      const parsed = parseGrant({ grant: claim });
      if (!parsed.ok) return deny(claim, 'malformed', now);

      const row = await deps.accounts.find(parsed.grant.accountId).catch(() => null);
      // Only a model key reaches this executor, whatever a grant says.
      if (row !== null && !isModelKeyAccount(row)) return deny(claim, 'kind_not_resolvable', now);
      const tenant = row === null ? null : await deps.provisioner.identityOf(row.tenantId as never);
      const identityBase = row === null || tenant === null ? null : { tenantId: row.tenantId as never, identityId: tenant.identityId, blastRadius: 'tenant' as const };
      const plane = row === null || identityBase === null ? null : await planeFacts(row, identityBase);

      // The plane's pinned origin, never the main-DB row's: it must be OpenRouter and nothing else.
      const pinnedToInference = plane !== null && plane.allowedOrigins.length === 1 && plane.allowedOrigins[0] === INFERENCE_ORIGIN;
      const canonicalized = canonicalizeInferenceRequest({ body, sha256: deps.sha256, call });
      if (!canonicalized.ok || !pinnedToInference) return deny(claim, 'digest_mismatch', now);
      const canonical = canonicalized.canonical;

      const approvalRow = parsed.grant.approvalId === 'policy' ? null : await deps.accounts.findApproval(parsed.grant.approvalId).catch(() => null);
      const delegation: DelegationFact =
        parsed.grant.delegationId === null ? { kind: 'none' } : ((await deps.accounts.findDelegation({ delegationId: parsed.grant.delegationId, now }).catch(() => null)) ?? { kind: 'none' });
      const usageRef: SecretRef | null = row === null ? null : { tenantId: row.tenantId as never, accountId: row.id as never, kind: row.kind };
      const requestBytes = new TextEncoder().encode(body).byteLength;
      const policyUsage =
        parsed.grant.approvalId !== 'policy' || usageRef === null
          ? { expired: false, limitsExceeded: false }
          : await Promise.all([deps.planeScope(usageRef), deps.usage.window({ ref: usageRef, now })]).then(
              ([scope, usage]) => decidePolicyUsage({ policy: scope?.approvalPolicy ?? null, usage, requestBytes, now }),
              () => ({ expired: true, limitsExceeded: true }),
            );
      const verdict = await deps.grantGate.present<'inference-executor'>({
        grant: claim,
        signature,
        issuerPublicKey: deps.issuerPublicKey,
        now,
        expected: expectedBindingFor<'inference-executor'>({ run, presenter, row, plane, allowedDriveIds: parsed.grant.callerCeiling.allowedDriveIds, delegation }),
        requestDigest: digestRequest({ canonical, hash: deps.hash }),
        requestOperation: canonical.operation,
        approval: approvalFactFor({ approvalId: parsed.grant.approvalId, approval: approvalRow, policyVersion: row?.policyVersion ?? 0, policyUsage }),
        verify: deps.verify,
        hash: deps.hash,
        rotationGraceMs: deps.rotationGraceMs,
      });
      if (!verdict.ok) return deny(claim, verdict.reason, now, verdict.reason === 'approval_mismatch' && policyUsage.limitsExceeded ? { ok: false, reason: 'limits_exceeded' } : REFUSED);
      if (row === null || identityBase === null || plane === null || usageRef === null) return deny(claim, 'version_mismatch', now);
      const grant: VerifiedGrant<'inference-executor'> = verdict.grant;

      if (grant.approvalId === 'policy') {
        const scope = await deps.planeScope(usageRef).catch(() => null);
        const reserved = await deps.usage.reserve({
          ref: usageRef,
          grantId: grant.grantId,
          bytes: requestBytes,
          now,
          admits: (usage) => {
            const decision = decidePolicyUsage({ policy: scope?.approvalPolicy ?? null, usage, requestBytes, now });
            return !decision.expired && !decision.limitsExceeded;
          },
        });
        if (!reserved) return deny(claim, 'approval_mismatch', now, { ok: false, reason: 'limits_exceeded' });
      }

      let announce: (result: InferenceResult) => void = () => undefined;
      let finished: Promise<void> = Promise.resolve();
      const started = new Promise<InferenceResult>((resolve) => {
        announce = resolve;
      });

      const act = async (): Promise<OperationOutcome> => {
        if (signal?.aborted) {
          announce({ ok: false, reason: 'upstream_unreachable' });
          return { kind: 'upstream_failed', upstreamStatus: null };
        }
        const resolved = await deps.store.resolve<'inference-executor', 'api_key'>({
          ref: { tenantId: identityBase.tenantId, accountId: grant.accountId, kind: 'api_key' },
          version: grant.credentialVersion,
          grant,
          identity: { ...identityBase, channel: 'inference-executor' },
        });
        if (!resolved.ok) {
          announce({ ok: false, reason: 'upstream_unreachable' });
          return { kind: 'upstream_failed', upstreamStatus: null };
        }
        const key = resolved.material.value;
        // Only the two pinned endpoints, chosen by the digested call, never by anything the caller names.
        const url = call === 'key_info' ? KEY_INFO_URL : INFERENCE_URL;
        const target = new URL(url);
        const sent = await deps.network.stream({
          method: call === 'key_info' ? 'GET' : 'POST',
          url,
          hostname: target.hostname,
          port: deps.upstreamPort ?? 443,
          headers:
            call === 'key_info'
              ? [['accept', 'application/json'], ['accept-encoding', 'identity'], ['authorization', `Bearer ${key}`]]
              : [
                  ['accept', 'text/event-stream, application/json'],
                  ['accept-encoding', 'identity'],
                  ['authorization', `Bearer ${key}`],
                  ['content-type', 'application/json'],
                  ['x-title', 'PageSpace'],
                ],
          body: new TextEncoder().encode(body),
        }, { signal });
        if (sent.kind !== 'response') {
          // Broken after the request was sent: OpenRouter may have run it, so the caller is told it may have (ADR 0009 I7).
          const afterSend = sent.kind === 'failed' && sent.phase === 'after_send';
          announce({ ok: false, reason: afterSend ? 'outcome_unknown' : 'upstream_unreachable' });
          return afterSend ? { kind: 'unknown' } : { kind: 'upstream_failed', upstreamStatus: null };
        }
        const upstream = sent;
        // The caller may go away after the headers arrived but before anyone pipes the body: cut it then too.
        if (signal !== undefined) {
          if (signal.aborted) sent.abort();
          else {
            signal.addEventListener('abort', sent.abort, { once: true });
            void sent.closed.finally(() => signal.removeEventListener('abort', sent.abort));
          }
        }
        const scrubber = createStreamScrubber({ knownValues: [key, `Bearer ${key}`] });
        async function* released(): AsyncGenerator<Uint8Array> {
          for await (const chunk of upstream.body) {
            const out = scrubber.push(chunk);
            if (out.byteLength > 0) yield out;
          }
          const tail = scrubber.flush();
          if (tail.byteLength > 0) yield tail;
        }
        const contentType = sent.headers.find(([name]) => name === 'content-type')?.[1] ?? '';
        announce({
          ok: true,
          status: sent.status,
          contentType: releasedContentType(contentType),
          body: released(),
          cancel: sent.abort,
          finished,
        });
        const how = await sent.closed;
        return how === 'complete' ? { kind: 'executed', upstreamStatus: sent.status } : { kind: 'unknown' };
      };

      const audited: Promise<AuditedExecution | null> = deps.audited
        .execute({ grant, canonical, now, auditResourceKeys: ['model'], act })
        .catch(() => null)
        .finally(async () => {
          if (grant.approvalId === 'policy') await deps.usage.finish({ grantId: grant.grantId, now: deps.now() }).catch(() => undefined);
        });
      finished = audited.then(async (result) => {
        if (result?.ok) await deps.accounts.touchLastUsed({ id: row.id, at: now }).catch(() => undefined);
      });
      // `act` never ran (the allowed row was refused) or threw before announcing: say so, never hang.
      void audited.then((result) => announce(result === null || !result.ok ? { ok: false, reason: 'audit_unavailable' } : { ok: false, reason: 'upstream_unreachable' }));
      return started;
    },
  };
}
