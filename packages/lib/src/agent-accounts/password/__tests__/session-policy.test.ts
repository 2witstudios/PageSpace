import { describe, it } from 'vitest';
import { createHash, createHash as h } from 'node:crypto';
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { AgentPageId, ApprovalId, ConversationId, GrantId, HashBytes, Nonce, PresenterKeyId, RunId, SessionId, UserId } from '../../grant';
import { assert } from './riteway';
import { ALWAYS_ALLOWED_BY_CLASS } from '../../always-allowed-by-class';
import { authorize, authorizeBrowserLogin, authorizeSessionRestore } from '../../authorize';
import { DEFAULT_SESSION_POLICY, SESSION_RESTORE_OPERATION, decideSessionPolicyEdit, sessionApprovalPolicyFor, sessionPolicyOf, sessionPolicySetterOf, storedSessionPolicy } from '../session-policy';

const sha3: HashBytes = (bytes) => createHash('sha3-256').update(bytes).digest('hex');
const sha256: HashBytes = (bytes) => h('sha256').update(bytes).digest('hex');
const NOW = 1_800_000_000_000;
const HUMAN = 'user_h' as UserId;
const SITES = ['https://shop.example:443'];

describe('sessionPolicyOf / decideSessionPolicyEdit', () => {
  it('reads defaults for anything malformed, and never allows scheduled reuse without standing reuse', () => {
    assert({
      given: 'no policy, a malformed one, an over-long one, and scheduled without reuse',
      should: 'give 7 days asking each time, and drop the scheduled flag',
      actual: [sessionPolicyOf(null), sessionPolicyOf({ maxAgeDays: 'x' }), sessionPolicyOf({ maxAgeDays: 400 }), sessionPolicyOf({ maxAgeDays: 3, allowScheduled: true })],
      expected: [DEFAULT_SESSION_POLICY, DEFAULT_SESSION_POLICY, DEFAULT_SESSION_POLICY, { maxAgeDays: 3, reuseWithoutAsking: false, allowScheduled: false }],
    });
  });

  it('marks a longer life, reuse without asking or scheduled reuse as widening, and a shorter life or switching them off as not', () => {
    const current = { maxAgeDays: 7, reuseWithoutAsking: true, allowScheduled: false };
    const widens = (next: typeof current) => {
      const verdict = decideSessionPolicyEdit({ current, next });
      return verdict.ok ? verdict.widens : verdict.reason;
    };
    assert({
      given: 'five edits',
      should: 'widen for 30 days and scheduled reuse; narrow for 1 day and reuse off; refuse scheduled without reuse',
      actual: [widens({ ...current, maxAgeDays: 30 }), widens({ ...current, allowScheduled: true }), widens({ ...current, maxAgeDays: 1 }), widens({ ...current, reuseWithoutAsking: false }), widens({ maxAgeDays: 7, reuseWithoutAsking: false, allowScheduled: true })],
      expected: [true, true, false, false, 'scheduled_needs_reuse'],
    });
  });

  it('reads who set the stored settings, and nobody for settings never set or set by no one', () => {
    assert({
      given: 'settings stored with a setter, without one, and none at all',
      should: 'give the setter, then null twice — and the settings themselves without the setter',
      actual: [sessionPolicySetterOf(storedSessionPolicy({ policy: DEFAULT_SESSION_POLICY, setByUserId: 'user_admin' })), sessionPolicySetterOf({ maxAgeDays: 7 }), sessionPolicySetterOf(null), sessionPolicyOf(storedSessionPolicy({ policy: DEFAULT_SESSION_POLICY, setByUserId: 'user_admin' }))],
      expected: ['user_admin', null, null, DEFAULT_SESSION_POLICY],
    });
  });

  it('classes reusing a saved sign-in as write (coverable by a standing approval) while typing the password stays never-standing privilege', () => {
    assert({ given: 'the two operations', should: 'allow standing coverage for the restore only', actual: [SESSION_RESTORE_OPERATION, ALWAYS_ALLOWED_BY_CLASS.write, ALWAYS_ALLOWED_BY_CLASS.privilege], expected: [{ class: 'write', name: 'browser.session.restore' }, true, false] });
  });
});

const sessionRow = (over: Record<string, unknown> = {}) =>
  ({
    id: 'acct_session',
    kind: 'session',
    ownerKind: 'agent_page',
    ownerUserId: null,
    ownerAgentPageId: 'page_a',
    ownerDriveId: 'drive_1',
    tenantId: 'drive:drive_1',
    name: 'Shop (signed in)',
    providerSlug: null,
    allowedOrigins: SITES,
    auxiliaryOrigins: [],
    resourceRestrictions: {},
    approvalPolicy: null,
    credentialVersion: 1,
    policyVersion: 1,
    acknowledgment: 'dedicated_agent_account',
    sessionFormat: 'storage-state-v1',
    sessionHttpEnabled: false,
    status: 'active',
    upstreamRevocation: null,
    lastUsedAt: null,
    publicKey: null,
    loginName: null,
    loginAccountId: 'acct_login',
    sessionUserId: HUMAN,
    sessionAgentPageId: 'page_a',
    sessionGlobalAssistant: false,
    sessionExpiresAt: new Date(NOW + 60_000),
    sessionPolicy: null,
    createdAt: new Date(NOW - 10_000),
    updatedAt: new Date(NOW - 10_000),
    revokedAt: null,
    ...over,
  }) as unknown as AgentAccountRecord;

const base = {
  caller: { actorUserId: HUMAN, actingHumanUserId: HUMAN, sessionId: 'sess_1' as SessionId, agentPageId: 'page_a' as AgentPageId, conversationId: 'conv_1' as ConversationId, runId: 'run_1' as RunId, callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null } },
  account: sessionRow(),
  facts: { humanDriveRole: 'MEMBER' as const, agentPagePermission: 'edit' as const, agentBoundToAccount: false, boundAgentPageIds: [], delegation: { kind: 'live_session' as const }, ceilingAdmitsAccount: true },
  approvals: [] as never[],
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

describe('authorizeSessionRestore', () => {
  it('given no standing approval, should ask (without step-up); given the "reuse without asking" policy, should grant browser-worker by policy', () => {
    const asked = authorizeSessionRestore(base);
    const standing = authorizeSessionRestore({ ...base, account: sessionRow({ approvalPolicy: sessionApprovalPolicyFor({ allowedOrigins: SITES as never, until: NOW + 60_000, approver: HUMAN }) }) });
    assert({
      given: 'a saved sign-in for this person',
      should: 'ask without a passkey, or grant by the standing approval',
      actual: [asked.ok ? 'granted' : [asked.reason, 'stepUp' in asked ? asked.stepUp : null], standing.ok ? [standing.grant.aud, standing.grant.accountKind, standing.grant.approvalId, standing.grant.operation] : standing.reason],
      expected: [['approval_required', false], ['browser-worker', 'session', 'policy', { class: 'write', name: 'browser.session.restore' }]],
    });
  });

  it('given another person’s turn, an expired sign-in or a site it does not cover, should refuse', () => {
    const otherPerson = authorizeSessionRestore({ ...base, caller: { ...base.caller, actorUserId: 'user_x' as UserId, actingHumanUserId: 'user_x' as UserId } });
    const expired = authorizeSessionRestore({ ...base, account: sessionRow({ sessionExpiresAt: new Date(NOW - 1) }) });
    const elsewhere = authorizeSessionRestore({ ...base, origin: 'https://evil.example' });
    assert({ given: 'three refusals', should: 'be unavailable, unavailable and destination_denied', actual: [otherPerson, expired, elsewhere].map((v) => (v.ok ? 'granted' : v.reason)), expected: ['account_unavailable', 'account_unavailable', 'destination_denied'] });
  });

  it('given another agent’s turn of the same person, or their global assistant’s, should refuse a sign-in saved through agent A', () => {
    // The person's own login, attached to agents A and B: every one of these runs may use the login itself.
    const own = { ownerKind: 'user', ownerUserId: HUMAN, ownerAgentPageId: null, ownerDriveId: null, tenantId: `user:${HUMAN}` } as const;
    const attached = { ...base.facts, humanDriveRole: null, agentBoundToAccount: true, boundAgentPageIds: ['page_a', 'page_b'] as AgentPageId[] };
    const restore = (account: Partial<AgentAccountRecord>, agentPageId: string | null) =>
      authorizeSessionRestore({ ...base, account: sessionRow({ ...own, ...account }), facts: { ...attached, agentBoundToAccount: agentPageId !== null }, caller: { ...base.caller, agentPageId: agentPageId as AgentPageId | null } });
    const throughA = { sessionAgentPageId: 'page_a', sessionGlobalAssistant: false };
    const throughGlobal = { sessionAgentPageId: null, sessionGlobalAssistant: true };
    assert({
      given: 'a sign-in saved through A, asked for by A, B and the global assistant; one saved by the global assistant, asked for by it and by A; one naming no agent',
      should: 'grant only the agent each was saved through; refuse every other as unavailable',
      actual: [
        restore(throughA, 'page_a'),
        restore(throughA, 'page_b'),
        restore(throughA, null),
        restore(throughGlobal, null),
        restore(throughGlobal, 'page_a'),
        restore({ sessionAgentPageId: null, sessionGlobalAssistant: null }, null),
      ].map((v) => (v.ok ? 'granted' : v.reason)),
      expected: ['approval_required', 'account_unavailable', 'account_unavailable', 'approval_required', 'account_unavailable', 'account_unavailable'],
    });
  });

  it('given a saved sign-in asked for by the HTTP path, or a login path, should refuse the kind (http-executor still needs sessionHttp)', () => {
    const http = authorize({ ...base, presenter: { ...base.presenter, channel: 'http-executor' }, request: { channel: 'http-executor', method: 'GET', url: 'https://shop.example/', headers: {}, body: new Uint8Array(0) }, registry: [] });
    const login = authorizeBrowserLogin(base);
    assert({ given: 'the HTTP and password-login paths', should: 'both be kind_not_supported', actual: [http, login].map((v) => (v.ok ? 'granted' : v.reason)), expected: ['kind_not_supported', 'kind_not_supported'] });
  });

  it('given an approval of this restore given in this conversation, should spend it', () => {
    const asked = authorizeSessionRestore(base);
    if (asked.ok || asked.reason !== 'approval_required') throw new Error('expected approval_required');
    const approved = authorizeSessionRestore({ ...base, approvals: [{ approvalId: 'appr_1' as ApprovalId, accountId: 'acct_session', requestDigest: asked.digest, expiresAt: NOW + 60_000, consumed: false, steppedUp: false } as never] });
    assert({ given: 'a one-off approval without step-up', should: 'grant and consume it', actual: approved.ok ? approved.approvalToConsume : approved.reason, expected: 'appr_1' });
  });
});
