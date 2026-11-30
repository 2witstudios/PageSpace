/**
 * ADR 0009 — `authorizeInference`: one model call on a person's own model key. Pinned here:
 * - only the acting human's OWN model key is usable, and an account that is not a model key never is;
 * - the grant is for the inference executor and never names an agent page;
 * - a live session or the person's inference delegation stands for them; neither → nothing is issued;
 * - the policy written at enrollment covers every call within its limits, and refuses past them;
 * - `authorize` (http_request) refuses a model key outright, so an agent cannot reach it as a tool.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { ConversationId, DelegationId, GrantId, HashBytes, Nonce, PresenterKeyId, RunId, SessionId, UserId } from '../../grant';
import { authorize, authorizeInference } from '../../authorize';
import { INFERENCE_ORIGIN, MODEL_KEY_PROVIDER_SLUG, MODEL_KEY_SCOPE, modelKeyApprovalPolicy } from '../model-key';

const sha3: HashBytes = (bytes) => createHash('sha3-256').update(bytes).digest('hex');
const sha256: HashBytes = (bytes) => createHash('sha256').update(bytes).digest('hex');
const NOW = 1_800_000_000_000;
const HUMAN = 'user_h' as UserId;
const body = JSON.stringify({ model: 'openai/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream: true });

const modelKey = {
  id: 'acct_mk',
  kind: 'api_key',
  ownerKind: 'user',
  ownerUserId: HUMAN,
  ownerAgentPageId: null,
  ownerDriveId: null,
  tenantId: `user:${HUMAN}`,
  name: 'OpenRouter model key',
  providerSlug: MODEL_KEY_PROVIDER_SLUG,
  allowedOrigins: [INFERENCE_ORIGIN],
  auxiliaryOrigins: [],
  resourceRestrictions: {},
  approvalPolicy: modelKeyApprovalPolicy({ approver: HUMAN }),
  credentialVersion: 1,
  policyVersion: 1,
  acknowledgment: 'dedicated_agent_account',
  sessionFormat: null,
  sessionHttpEnabled: false,
  status: 'active',
  upstreamRevocation: null,
  lastUsedAt: null,
  createdAt: new Date(NOW - 10_000),
  updatedAt: new Date(NOW - 10_000),
  revokedAt: null,
} as unknown as AgentAccountRecord;

const delegation = {
  kind: 'delegation' as const,
  delegationId: 'del_1' as DelegationId,
  accountId: 'acct_mk' as never,
  agentPageId: null,
  delegatedBy: HUMAN,
  scope: MODEL_KEY_SCOPE,
  expired: false,
  revoked: false,
};

type Overrides = {
  readonly account?: AgentAccountRecord | null;
  readonly sessionId?: SessionId | null;
  readonly actingHumanUserId?: UserId;
  readonly delegation?: typeof delegation | { readonly kind: 'none' };
  readonly usage?: { usesThisHour: number; bytesOutThisHour: number; concurrent: number };
  readonly body?: string;
};

function run(overrides: Overrides = {}) {
  const human = overrides.actingHumanUserId ?? HUMAN;
  return authorizeInference({
    caller: {
      actorUserId: human,
      actingHumanUserId: human,
      sessionId: overrides.sessionId === undefined ? ('sess_1' as SessionId) : overrides.sessionId,
      conversationId: 'conv_1' as ConversationId,
      runId: 'run_1' as RunId,
      callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null },
    },
    account: overrides.account === undefined ? modelKey : overrides.account,
    facts: { humanDriveRole: null, agentPagePermission: 'none', agentBoundToAccount: false, boundAgentPageIds: [], delegation: overrides.delegation ?? { kind: 'none' }, ceilingAdmitsAccount: true },
    body: overrides.body ?? body,
    sha256,
    approvals: [],
    usage: overrides.usage ?? { usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 },
    presenter: { keyId: 'pk_1' as PresenterKeyId, channel: 'inference-executor' },
    now: NOW,
    grantId: 'g_1' as GrantId,
    nonce: 'n_1' as Nonce,
    ttlMs: 60_000,
    hash: sha3,
  });
}


/** What an authorization came to: `issued`, else the refusal's reason. */
const verdictOutcome = (verdict: { ok: true } | { ok: false; reason: string }): string => (verdict.ok ? 'issued' : verdict.reason);

describe('authorizeInference', () => {
  it('given the person in a live session and their own model key, should issue an inference-executor grant naming no agent page, by policy', () => {
    const actual = run();
    expect(verdictOutcome(actual)).toBe('issued');
    expect(actual.ok && { aud: actual.grant.aud, agentPageId: actual.grant.agentPageId, approvalId: actual.grant.approvalId, op: actual.grant.operation, delegationId: actual.grant.delegationId, resources: actual.canonical.resources }).toEqual({
      aud: 'inference-executor',
      agentPageId: null,
      approvalId: 'policy',
      op: { class: 'write', name: 'openrouter.chat_completion' },
      delegationId: null,
      resources: [['model', 'openai/gpt-5.5']],
    });
  });

  it('given an unattended run with the inference delegation, should carry the delegation; without one, should issue nothing', () => {
    const delegated = run({ sessionId: null, delegation });
    const none = run({ sessionId: null });
    expect([delegated.ok && delegated.grant.delegationId, verdictOutcome(none)]).toEqual(['del_1', 'account_unavailable']);
  });

  it('given someone else running the call, should be unavailable exactly as a missing key', () => {
    expect([run({ actingHumanUserId: 'user_other' as UserId }), run({ account: null })].map((verdict) => verdictOutcome(verdict))).toEqual(['account_unavailable', 'account_unavailable']);
  });

  it('given an ordinary api_key account, a revoked model key or a not-yet-stored one, should refuse', () => {
    const actual = [
      run({ account: { ...modelKey, providerSlug: null } as AgentAccountRecord }),
      run({ account: { ...modelKey, status: 'revoked' } as AgentAccountRecord }),
      run({ account: { ...modelKey, credentialVersion: 0 } as AgentAccountRecord }),
    ].map((verdict) => verdictOutcome(verdict));
    expect(actual).toEqual(['account_unavailable', 'account_unavailable', 'not_provisioned']);
  });

  it('given a model key whose stored origin is not OpenRouter, should refuse the destination', () => {
    const actual = run({ account: { ...modelKey, allowedOrigins: ['https://evil.example'] } as AgentAccountRecord });
    expect(verdictOutcome(actual)).toBe('destination_denied');
  });

  it('given the hourly ceiling reached, should refuse with limits_exceeded rather than ask anyone', () => {
    const actual = run({ usage: { usesThisHour: 1200, bytesOutThisHour: 0, concurrent: 0 } });
    expect(verdictOutcome(actual)).toBe('limits_exceeded');
  });

  it('given a body that is not a model call, should refuse the request', () => {
    const actual = run({ body: '{"messages":[]}' });
    expect(verdictOutcome(actual)).toBe('request_refused');
  });
});

describe('authorize (http_request) on a model key', () => {
  it('given an agent asking to send a request with a model key, should refuse it as an unsupported kind', () => {
    const actual = authorize({
      caller: { actorUserId: HUMAN, actingHumanUserId: HUMAN, sessionId: 'sess_1' as SessionId, agentPageId: null, conversationId: 'conv_1' as ConversationId, runId: 'run_1' as RunId, callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null } },
      account: modelKey,
      facts: { humanDriveRole: null, agentPagePermission: 'none', agentBoundToAccount: false, boundAgentPageIds: [], delegation: { kind: 'none' }, ceilingAdmitsAccount: true },
      request: { channel: 'http-executor', method: 'POST', url: 'https://openrouter.ai/api/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(body) },
      registry: [],
      approvals: [],
      usage: { usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 },
      presenter: { keyId: 'pk_1' as PresenterKeyId, channel: 'http-executor' },
      now: NOW,
      grantId: 'g_1' as GrantId,
      nonce: 'n_1' as Nonce,
      ttlMs: 60_000,
      hash: sha3,
    });
    expect(verdictOutcome(actual)).toBe('kind_not_supported');
  });
});
