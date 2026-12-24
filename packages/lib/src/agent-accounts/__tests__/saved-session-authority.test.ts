import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAccountRecord, CredentialVersion } from '@pagespace/db/schema/agent-accounts';
import { credentialActor } from '../../permissions/access-actor';
import type { AuthorizeCaller } from '../authorize';
import type { CanonicalOrigin } from '../canonical-request';
import type { AgentPageId, ApprovalId, ConversationId, PresenterKeyId, RunId, SessionId, UserId } from '../grant';
import { sessionApprovalPolicyFor } from '../password/session-policy';
import { FILL_SEAL_VERSION, type SealedFill } from '../password/fill-seal';
import { createSavedSessions, type SavedSessionDeps } from '../saved-session-authority';

const now = 1_800_000_000_000;
const owner = 'owner' as UserId;
const assistant = 'imago' as AgentPageId;
const origin = 'https://example.com:443' as CanonicalOrigin;
const actor = credentialActor(owner, null);
const caller: AuthorizeCaller = {
  actorUserId: owner, actingHumanUserId: owner, agentPageId: assistant,
  sessionId: 'session' as SessionId, conversationId: 'conversation' as ConversationId, runId: 'run' as RunId,
  callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null },
};
const login: AgentAccountRecord = {
  id: 'login', kind: 'password', name: 'Login', ownerKind: 'user', ownerUserId: owner,
  ownerAgentPageId: null, ownerDriveId: null, tenantId: 'user:owner', providerSlug: null,
  allowedOrigins: [origin], auxiliaryOrigins: [], resourceRestrictions: {}, approvalPolicy: null,
  credentialVersion: 1, policyVersion: 1, acknowledgment: 'dedicated_agent_account',
  sessionFormat: null, sessionHttpEnabled: false, status: 'active', upstreamRevocation: null,
  lastUsedAt: null, createdAt: new Date(now), updatedAt: new Date(now), revokedAt: null, publicKey: null,
  loginName: 'site-user', sessionPolicy: null, loginAccountId: null, sessionAgentPageId: null,
  sessionUserId: null, sessionExpiresAt: null, sessionGlobalAssistant: null,
};
const signIn: AgentAccountRecord = {
  ...login, id: 'saved', kind: 'session', sessionFormat: 'storage-state-v1', loginAccountId: login.id,
  sessionAgentPageId: assistant, sessionUserId: owner, sessionGlobalAssistant: false,
  sessionExpiresAt: new Date(now + 60_000),
};
const sealed: SealedFill = { v: FILL_SEAL_VERSION, epk: 'ephemeral-key', iv: 'iv', ct: 'ciphertext', tag: 'tag' };

function setup() {
  const accounts = {
    find: vi.fn<SavedSessionDeps['accounts']['find']>().mockImplementation(async (id) => id === login.id ? login : signIn),
    markRevoked: vi.fn<SavedSessionDeps['accounts']['markRevoked']>().mockResolvedValue({ ...signIn, status: 'revoked' }),
    markErasePending: vi.fn<SavedSessionDeps['accounts']['markErasePending']>(),
    findLiveSession: vi.fn<SavedSessionDeps['accounts']['findLiveSession']>().mockResolvedValue(signIn),
    boundAgentPageIds: vi.fn<SavedSessionDeps['accounts']['boundAgentPageIds']>().mockResolvedValue([]),
    openApprovals: vi.fn<SavedSessionDeps['accounts']['openApprovals']>().mockResolvedValue([]),
    activeDelegation: vi.fn<SavedSessionDeps['accounts']['activeDelegation']>().mockResolvedValue(null),
    consumeApproval: vi.fn<SavedSessionDeps['accounts']['consumeApproval']>().mockResolvedValue(false),
    insert: vi.fn<SavedSessionDeps['accounts']['insert']>().mockResolvedValue(signIn),
    remove: vi.fn<SavedSessionDeps['accounts']['remove']>(),
    setCredentialVersion: vi.fn<SavedSessionDeps['accounts']['setCredentialVersion']>(),
    listLiveSessionsOfLogin: vi.fn<SavedSessionDeps['accounts']['listLiveSessionsOfLogin']>().mockResolvedValue([]),
    insertDelegation: vi.fn<SavedSessionDeps['accounts']['insertDelegation']>(),
  };
  const plane = {
    delete: vi.fn<SavedSessionDeps['plane']['delete']>().mockResolvedValue({ ok: true, removed: true, upstream: 'not_attempted' }),
    revoke: vi.fn<SavedSessionDeps['plane']['revoke']>().mockResolvedValue({ ok: true, revokedAt: now }),
    usage: vi.fn<SavedSessionDeps['plane']['usage']>().mockResolvedValue({ ok: false, reason: 'plane_unavailable' }),
    browserRestore: vi.fn<SavedSessionDeps['plane']['browserRestore']>().mockResolvedValue({ ok: false, reason: 'plane_unavailable' }),
    captureKey: vi.fn<SavedSessionDeps['plane']['captureKey']>().mockResolvedValue({ ok: true, key: { keyId: 'capture', publicKey: 'public-key' } }),
    sessionPut: vi.fn<SavedSessionDeps['plane']['sessionPut']>().mockResolvedValue({ ok: true, version: 1 as CredentialVersion }),
  };
  const facts = {
    pagePermission: vi.fn<SavedSessionDeps['facts']['pagePermission']>().mockResolvedValue('edit'),
    driveRole: vi.fn<SavedSessionDeps['facts']['driveRole']>().mockResolvedValue('OWNER'),
    driveConsenters: vi.fn<SavedSessionDeps['facts']['driveConsenters']>().mockResolvedValue([owner]),
  };
  const resolveRunCaller = vi.fn<SavedSessionDeps['resolveRunCaller']>().mockResolvedValue({ ...caller, agentPageId: null });
  const accessOf = vi.fn<SavedSessionDeps['accessOf']>().mockResolvedValue({ view: true, use: true, manage: true, grant: true, session_http: false });
  const sessions = createSavedSessions({
    accounts: accounts as unknown as SavedSessionDeps['accounts'],
    plane: plane as unknown as SavedSessionDeps['plane'],
    facts: facts as unknown as SavedSessionDeps['facts'],
    resolveRunCaller, accessOf,
    authorityKey: { keyId: 'key', publicKey: new Uint8Array(), sign: () => new Uint8Array(64) },
    presenterKeyId: 'presenter' as PresenterKeyId,
    hash: (value) => createHash('sha3-256').update(value).digest('hex'),
    sha256: (value) => createHash('sha256').update(value).digest('hex'),
    now: () => now, newId: () => 'test-id', grantTtlMs: 30_000,
    lockAccount: async (_id, fn) => ({ acquired: true, result: await fn() }),
  });
  return { sessions, accounts, plane, facts, resolveRunCaller, accessOf };
}

const invalidation = { actor, caller, loginAccountId: login.id, sessionAccountId: signIn.id };
const restoreRequest = { actor, caller, loginAccountId: login.id, origin, prepareSeal: async () => ({ fillId: 'fill', publicKey: 'public-key' }) };
const saveRequest = { actor, caller, loginAccountId: login.id, capture: async () => sealed };

describe('Imago saved sign-ins', () => {
  it('checks the person, saved-session binding and current permission before cleanup', async () => {
    const { sessions, accounts, resolveRunCaller } = setup();
    expect(await sessions.invalidateRestoredSession({ ...invalidation, actor: credentialActor('other', null) })).toBe(false);
    expect(accounts.find).not.toHaveBeenCalled();
    accounts.find.mockResolvedValueOnce(null);
    expect(await sessions.invalidateRestoredSession(invalidation)).toBe(true);
    accounts.find.mockResolvedValueOnce(login).mockResolvedValueOnce({ ...signIn, sessionUserId: 'other' })
      .mockResolvedValueOnce({ ...signIn, sessionGlobalAssistant: true });
    expect(await sessions.invalidateRestoredSession(invalidation)).toBe(false);
    expect(await sessions.invalidateRestoredSession(invalidation)).toBe(false);
    expect(await sessions.invalidateRestoredSession(invalidation)).toBe(false);
    resolveRunCaller.mockResolvedValueOnce(null);
    expect(await sessions.invalidateRestoredSession(invalidation)).toBe(false);
    accounts.find.mockResolvedValueOnce({ ...signIn, status: 'revoked' });
    expect(await sessions.invalidateRestoredSession(invalidation)).toBe(true);
    expect(accounts.markRevoked).not.toHaveBeenCalled();
  });

  it('queues erasure only for the rejected sign-in if the plane is unreachable', async () => {
    const { sessions, accounts, plane } = setup();
    accounts.find.mockResolvedValueOnce({ ...signIn, status: 'needs_reauth' });
    plane.delete.mockRejectedValueOnce(new Error('plane offline'));
    expect(await sessions.invalidateRestoredSession(invalidation)).toBe(true);
    expect(plane.revoke).toHaveBeenCalledWith({ ref: { tenantId: signIn.tenantId, accountId: signIn.id, kind: 'session' } });
    expect(accounts.markErasePending).toHaveBeenCalledWith({ id: signIn.id, at: now });

    accounts.markRevoked.mockResolvedValueOnce(null);
    expect(await sessions.invalidateRestoredSession(invalidation)).toBe(true);
    expect(plane.delete).toHaveBeenCalledTimes(1);

    plane.delete.mockResolvedValueOnce({ ok: false, reason: 'not_found' });
    expect(await sessions.invalidateRestoredSession(invalidation)).toBe(true);
    expect(accounts.markErasePending).toHaveBeenCalledTimes(1);
  });

  it('requires a live login and refuses a turn after its access changes', async () => {
    const { sessions, accounts, resolveRunCaller } = setup();
    expect(await sessions.requestSessionRestore({ ...restoreRequest, actor: credentialActor('other', null) })).toEqual({ ok: false, reason: 'refused' });
    accounts.find.mockResolvedValueOnce(null).mockResolvedValueOnce(signIn)
      .mockResolvedValueOnce({ ...login, status: 'revoked' }).mockResolvedValueOnce({ ...login, credentialVersion: 0 });
    for (let i = 0; i < 4; i += 1) {
      expect(await sessions.requestSessionRestore(restoreRequest)).toEqual({ ok: false, reason: 'no_saved_session' });
    }
    resolveRunCaller.mockResolvedValueOnce(null);
    expect(await sessions.requestSessionRestore(restoreRequest)).toEqual({ ok: false, reason: 'refused' });
    expect(accounts.findLiveSession).not.toHaveBeenCalled();
  });

  it('keeps one-time restore approval bound to the original agent and person', async () => {
    const { sessions, accounts, plane } = setup();
    const decision = await sessions.requestSessionRestore(restoreRequest);
    expect(decision).toMatchObject({ ok: false, reason: 'approval_required', sessionAccountId: signIn.id,
      subject: { account: login.name, login: { site: 'example.com', username: 'site-user', saved: true } } });
    if (decision.ok || decision.reason !== 'approval_required') throw new Error('Expected a restore approval');
    accounts.openApprovals.mockResolvedValue([{
      approvalId: 'approval' as ApprovalId, accountId: signIn.id, requestDigest: decision.digest,
      consumed: false, steppedUp: true, expiresAt: now + 60_000,
    }]);
    expect(await sessions.requestSessionRestore({ ...restoreRequest, prepareSeal: async () => null })).toEqual({ ok: false, reason: 'browser_unavailable' });
    expect(await sessions.requestSessionRestore(restoreRequest)).toMatchObject({ ok: false, reason: 'approval_required' });
    expect(plane.browserRestore).not.toHaveBeenCalled();

    accounts.consumeApproval.mockResolvedValueOnce(true);
    expect(await sessions.requestSessionRestore(restoreRequest)).toEqual({ ok: false, reason: 'plane_unavailable' });
    expect(plane.browserRestore).toHaveBeenCalledWith(expect.objectContaining({
      grant: expect.objectContaining({ accountId: signIn.id, agentPageId: assistant, human: { userId: owner, sessionId: caller.sessionId } }),
    }));
  });

  it('uses only the matching Classic session when restoring a Classic sign-in', async () => {
    const { sessions, accounts, facts } = setup();
    const classic = { ...caller, agentPageId: null };
    accounts.find.mockResolvedValueOnce({ ...login, loginName: null });
    accounts.findLiveSession.mockResolvedValueOnce({ ...signIn, sessionAgentPageId: null, sessionGlobalAssistant: true });
    expect(await sessions.requestSessionRestore({ ...restoreRequest, caller: classic })).toMatchObject({
      ok: false, reason: 'approval_required', subject: { login: { site: 'example.com', username: null, saved: true } },
    });
    expect(accounts.findLiveSession).toHaveBeenCalledWith({ loginAccountId: login.id, userId: owner, agentPageId: null, now });
    expect(facts.pagePermission).not.toHaveBeenCalled();
  });

  it('refuses a scheduled restore when the saved sign-in has no delegation', async () => {
    const { sessions, accounts, plane } = setup();
    accounts.findLiveSession.mockResolvedValueOnce({ ...signIn,
      approvalPolicy: sessionApprovalPolicyFor({ allowedOrigins: [origin], until: now + 60_000, approver: owner }),
    });
    const result = await sessions.requestSessionRestore({ ...restoreRequest, caller: { ...caller, sessionId: null } });
    expect(result).toMatchObject({ ok: false });
    expect(accounts.activeDelegation).toHaveBeenCalledWith(expect.objectContaining({ accountId: signIn.id, agentPageId: assistant, delegatedByUserId: owner }));
    expect(plane.browserRestore).not.toHaveBeenCalled();
  });

  it('restores an approved Imago session using its selected workspace identity', async () => {
    const { sessions, accounts, facts, plane } = setup();
    accounts.findLiveSession.mockResolvedValueOnce({
      ...signIn, ownerKind: 'agent_page', ownerUserId: null, ownerAgentPageId: assistant, ownerDriveId: 'home', tenantId: 'drive:home',
      approvalPolicy: sessionApprovalPolicyFor({ allowedOrigins: [origin], until: now + 60_000, approver: owner }),
    });
    plane.usage.mockResolvedValueOnce({ ok: true, usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 });
    plane.browserRestore.mockResolvedValueOnce({ ok: true, sealed, expiresAt: now + 5_000 });
    expect(await sessions.requestSessionRestore(restoreRequest)).toEqual({
      ok: true, origin, sealed, fillId: 'fill', expiresAt: now + 5_000, sessionAccountId: signIn.id, signedInUntil: now + 60_000,
    });
    expect(facts.driveRole).toHaveBeenCalledWith({ actor, driveId: 'home' });
    expect(accounts.consumeApproval).not.toHaveBeenCalled();
  });

  it('saves only the current person’s sign-in after checking login settings and drive scope', async () => {
    const { sessions, accounts, resolveRunCaller, accessOf } = setup();
    expect(await sessions.saveBrowserSession({ ...saveRequest, caller: { ...caller, sessionId: null } })).toEqual({ ok: false, reason: 'refused' });
    accounts.find.mockResolvedValueOnce(null);
    expect(await sessions.saveBrowserSession(saveRequest)).toEqual({ ok: false, reason: 'account_unavailable' });
    resolveRunCaller.mockResolvedValueOnce(null);
    expect(await sessions.saveBrowserSession(saveRequest)).toEqual({ ok: false, reason: 'refused' });
    accessOf.mockResolvedValueOnce({ view: true, use: false, manage: false, grant: false, session_http: false });
    expect(await sessions.saveBrowserSession(saveRequest)).toEqual({ ok: false, reason: 'account_unavailable' });
    expect(await sessions.saveBrowserSession({ ...saveRequest, caller: {
      ...caller, callerCeiling: { allowedDriveIds: ['home'], originatingMcpTokenId: null },
    } })).toEqual({ ok: false, reason: 'account_unavailable' });
    accounts.find.mockResolvedValueOnce({ ...login, sessionPolicy: { maxAgeDays: 0 } });
    expect(await sessions.saveBrowserSession(saveRequest)).toEqual({ ok: false, reason: 'not_saved' });
    expect(accounts.insert).not.toHaveBeenCalled();
  });

  it('cleans up an unpublished row when capture or vault storage fails', async () => {
    const { sessions, accounts, plane } = setup();
    plane.captureKey.mockResolvedValueOnce({ ok: false, reason: 'plane_unavailable' });
    expect(await sessions.saveBrowserSession(saveRequest)).toEqual({ ok: false, reason: 'plane_unavailable' });
    expect(await sessions.saveBrowserSession({ ...saveRequest, capture: async () => { throw new Error('browser closed'); } })).toEqual({ ok: false, reason: 'browser_unavailable' });
    plane.sessionPut.mockResolvedValueOnce({ ok: false, reason: 'version_conflict' });
    expect(await sessions.saveBrowserSession(saveRequest)).toEqual({ ok: false, reason: 'store_refused' });
    expect(accounts.remove.mock.calls).toEqual([[signIn.id], [signIn.id], [signIn.id]]);

    plane.sessionPut.mockResolvedValueOnce({ ok: false, reason: 'plane_unavailable' });
    expect(await sessions.saveBrowserSession(saveRequest)).toEqual({ ok: false, reason: 'plane_unavailable' });
    expect(plane.delete).toHaveBeenCalledWith({ ref: { tenantId: signIn.tenantId, accountId: signIn.id, kind: 'session' } });
  });

  it('publishes a saved session for Imago and revokes only its previous session', async () => {
    const { sessions, accounts, plane } = setup();
    const previous = { ...signIn, id: 'previous-imago-session' };
    accounts.listLiveSessionsOfLogin.mockResolvedValueOnce([signIn, previous]);
    expect(await sessions.saveBrowserSession(saveRequest)).toMatchObject({ ok: true, sessionAccountId: signIn.id });
    expect(accounts.insert).toHaveBeenCalledWith(expect.objectContaining({ draft: expect.objectContaining({
      savedSession: expect.objectContaining({ sessionAgentPageId: assistant, sessionUserId: owner }),
    }) }));
    expect(accounts.listLiveSessionsOfLogin).toHaveBeenCalledWith(expect.objectContaining({ loginAccountId: login.id, userId: owner, agentPageId: assistant }));
    expect(plane.delete).toHaveBeenCalledWith({ ref: { tenantId: signIn.tenantId, accountId: previous.id, kind: 'session' } });
    expect(accounts.markRevoked).toHaveBeenCalledTimes(1);
  });
});
