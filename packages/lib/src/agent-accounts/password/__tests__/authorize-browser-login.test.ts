/**
 * Slice 4 — `authorizeBrowserLogin`: a website login is the same intersection as an HTTP request or an SSH
 * command, over one canonical `fill` on one of the account's sites; it is `privilege`, so it always asks
 * with step-up, and its grant is for `browser-worker` alone.
 */
import { describe, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { AgentPageId, ApprovalId, ConversationId, GrantId, HashBytes, Nonce, PresenterKeyId, RunId, SessionId, UserId } from '../../grant';
import type { AccountApprovalPolicy } from '../../approval';
import { assert } from './riteway';
import { authorize, authorizeBrowserLogin, authorizeSsh } from '../../authorize';
import { canonicalizeBrowserLogin } from '../browser-login';
import { digestRequest } from '../../digest-request';

const sha3: HashBytes = (bytes) => createHash('sha3-256').update(bytes).digest('hex');
const sha256: HashBytes = (bytes) => createHash('sha256').update(bytes).digest('hex');
const NOW = 1_800_000_000_000;
const HUMAN = 'user_h' as UserId;
const SITES = ['https://login.shop.example:443', 'https://shop.example:443'];
const RUN = { human: 'user_h', agentPageId: 'page_a', conversationId: 'conv_1' };

const loginAccount = {
  id: 'acct_login',
  kind: 'password',
  ownerKind: 'agent_page',
  ownerUserId: null,
  ownerAgentPageId: 'page_a',
  ownerDriveId: 'drive_1',
  tenantId: 'drive:drive_1',
  name: 'Shop',
  providerSlug: null,
  allowedOrigins: SITES,
  auxiliaryOrigins: [],
  resourceRestrictions: {},
  approvalPolicy: null,
  credentialVersion: 1,
  policyVersion: 1,
  acknowledgment: 'dedicated_agent_account',
  sessionFormat: null,
  sessionHttpEnabled: false,
  status: 'active',
  upstreamRevocation: null,
  lastUsedAt: null,
  loginName: 'agent@shop.example',
  createdAt: new Date(NOW - 10_000),
  updatedAt: new Date(NOW - 10_000),
  revokedAt: null,
} as unknown as AgentAccountRecord;

const base = {
  caller: {
    actorUserId: HUMAN,
    actingHumanUserId: HUMAN,
    sessionId: 'sess_1' as SessionId,
    agentPageId: 'page_a' as AgentPageId,
    conversationId: 'conv_1' as ConversationId,
    runId: 'run_1' as RunId,
    callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null },
  },
  account: loginAccount,
  facts: { humanDriveRole: 'MEMBER' as const, agentPagePermission: 'edit' as const, agentBoundToAccount: false, boundAgentPageIds: [], delegation: { kind: 'live_session' as const }, ceilingAdmitsAccount: true },
  approvals: [],
  usage: { usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 },
  presenter: { keyId: 'exec_key_1' as PresenterKeyId, channel: 'browser-worker' as const },
  now: NOW,
  grantId: 'grant_1' as GrantId,
  nonce: 'nonce_1' as Nonce,
  ttlMs: 60_000,
  hash: sha3,
  sha256,
  origin: 'https://shop.example',
};

const canonical = canonicalizeBrowserLogin({ origin: 'https://shop.example', allowedOrigins: SITES, run: RUN, sha256 });
const DIGEST = canonical.ok ? digestRequest({ canonical: canonical.canonical, hash: sha3 }) : '';
const approval = (overrides: Record<string, unknown> = {}) => ({ approvalId: 'appr_1' as ApprovalId, accountId: 'acct_login', requestDigest: DIGEST, expiresAt: NOW + 60_000, consumed: false, steppedUp: true, ...overrides }) as never;

describe('authorizeBrowserLogin', () => {
  it('given no approval, should ask for the exact login with step-up', () => {
    const verdict = authorizeBrowserLogin(base);
    assert({
      given: 'a login to a pinned site with nothing approved',
      should: 'return approval_required for the login digest, step-up required',
      actual: verdict.ok ? 'granted' : { reason: verdict.reason, digest: 'digest' in verdict ? verdict.digest : null, stepUp: 'stepUp' in verdict ? verdict.stepUp : null },
      expected: { reason: 'approval_required', digest: DIGEST, stepUp: true },
    });
  });

  it('given a stepped-up approval of that login, should issue a browser-worker grant that consumes it', () => {
    const verdict = authorizeBrowserLogin({ ...base, approvals: [approval()] });
    assert({
      given: 'the approved digest',
      should: 'grant aud browser-worker, kind password, privilege/browser.login, consuming the approval',
      actual: verdict.ok ? { aud: verdict.grant.aud, kind: verdict.grant.accountKind, operation: verdict.grant.operation, digest: verdict.grant.requestDigest, consume: verdict.approvalToConsume } : verdict,
      expected: { aud: 'browser-worker', kind: 'password', operation: { class: 'privilege', name: 'browser.login' }, digest: DIGEST, consume: 'appr_1' },
    });
  });

  it('given an approval of this login given in another conversation, should still ask', () => {
    const verdict = authorizeBrowserLogin({ ...base, caller: { ...base.caller, conversationId: 'conv_2' as ConversationId }, approvals: [approval()] });
    assert({ given: 'the approval for conv_1 presented from conv_2', should: 'be approval_required', actual: verdict.ok ? 'granted' : verdict.reason, expected: 'approval_required' });
  });

  it('given an approval without step-up, or one for another site, should still ask', () => {
    const other = canonicalizeBrowserLogin({ origin: 'https://login.shop.example', allowedOrigins: SITES, run: RUN, sha256 });
    const otherDigest = other.ok ? digestRequest({ canonical: other.canonical, hash: sha3 }) : '';
    assert({
      given: 'an approval missing step-up, then one for login.shop.example',
      should: 'refuse both with approval_required',
      actual: [authorizeBrowserLogin({ ...base, approvals: [approval({ steppedUp: false })] }), authorizeBrowserLogin({ ...base, approvals: [approval({ requestDigest: otherDigest })] })].map((v) => (v.ok ? 'granted' : v.reason)),
      expected: ['approval_required', 'approval_required'],
    });
  });

  it('given a standing policy row on the account, should still never cover a login (privilege is never standing)', () => {
    const policy: AccountApprovalPolicy = { scope: { origins: SITES as never, operations: [{ class: 'privilege', name: 'browser.login' }], resources: [] }, trigger: 'irreversible_only', duration: null, limits: { maxUsesPerHour: 10, maxBytesOut: 1, maxConcurrent: 1 }, approver: HUMAN };
    const verdict = authorizeBrowserLogin({ ...base, account: { ...loginAccount, approvalPolicy: policy } as AgentAccountRecord });
    assert({ given: 'a tampered policy naming browser.login', should: 'refuse as class_never_always', actual: verdict.ok ? 'granted' : verdict.reason, expected: 'class_never_always' });
  });

  it('given a site the account is not pinned to, should refuse before any approval', () => {
    const verdict = authorizeBrowserLogin({ ...base, origin: 'https://evil.example' });
    assert({ given: 'an unpinned origin', should: 'be destination_denied', actual: verdict.ok ? 'granted' : verdict, expected: { ok: false, reason: 'destination_denied', rule: 'origin_not_allowed' } });
  });

  it('given a password account asked for by the HTTP or SSH paths, or an API key asked for by the login path, should refuse the kind', () => {
    const http = authorize({ ...base, presenter: { ...base.presenter, channel: 'http-executor' }, request: { channel: 'http-executor', method: 'GET', url: 'https://shop.example/', headers: {}, body: new Uint8Array(0) }, registry: [] });
    const ssh = authorizeSsh({ ...base, command: 'id', stdin: '' });
    const apiKey = authorizeBrowserLogin({ ...base, account: { ...loginAccount, kind: 'api_key' } as AgentAccountRecord });
    assert({
      given: 'the three crossings',
      should: 'refuse each with kind_not_supported',
      actual: [http, ssh, apiKey].map((v) => (v.ok ? 'granted' : v.reason)),
      expected: ['kind_not_supported', 'kind_not_supported', 'kind_not_supported'],
    });
  });

  it('given a caller who may not use the account, should be indistinguishable from a missing one', () => {
    assert({
      given: 'a view-only chatter, then no row',
      should: 'both be account_unavailable',
      actual: [authorizeBrowserLogin({ ...base, facts: { ...base.facts, agentPagePermission: 'view' } }), authorizeBrowserLogin({ ...base, account: null })].map((v) => (v.ok ? 'granted' : v.reason)),
      expected: ['account_unavailable', 'account_unavailable'],
    });
  });
});
