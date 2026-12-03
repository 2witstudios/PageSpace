import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import { credentialActor } from '../../permissions/access-actor';
import { createAccountAuthority, type AccountAuthorityDeps } from '../account-authority-executor';
import type { AuthorizeCaller } from '../authorize';
import type { AgentPageId, ApprovalId, ConversationId, PresenterKeyId, RunId, SessionId, UserId } from '../grant';
import type { CanonicalOrigin } from '../canonical-request';
import { sessionApprovalPolicyFor } from '../password/session-policy';

const now = 1_800_000_000_000;
const imago = { pageId: 'built-in', userId: 'owner', driveId: 'home' };
const actor = credentialActor(imago.userId, null);
const caller: AuthorizeCaller = {
  actorUserId: actor.userId as UserId,
  actingHumanUserId: actor.userId as UserId,
  agentPageId: imago.pageId as AgentPageId,
  sessionId: 'session' as SessionId,
  conversationId: 'conversation' as ConversationId,
  runId: 'run' as RunId,
  callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null },
};
const request = { channel: 'http-executor' as const, method: 'GET', url: 'https://api.example.com/items', headers: {}, body: new Uint8Array() };

function account(id: string, overrides: Partial<AgentAccountRecord> = {}): AgentAccountRecord {
  return {
    id, kind: 'api_key', name: id, ownerKind: 'user', ownerUserId: imago.userId,
    ownerAgentPageId: null, ownerDriveId: null, tenantId: 'user:owner',
    providerSlug: null, allowedOrigins: ['https://api.example.com:443'], auxiliaryOrigins: [],
    resourceRestrictions: {}, approvalPolicy: null, credentialVersion: 1, policyVersion: 1,
    acknowledgment: 'dedicated_agent_account', sessionFormat: null, sessionHttpEnabled: false,
    status: 'active', upstreamRevocation: null, lastUsedAt: null, createdAt: new Date(now),
    updatedAt: new Date(now), revokedAt: null, publicKey: null, loginName: null, sessionPolicy: null,
    loginAccountId: null, sessionAgentPageId: null, sessionUserId: null, sessionExpiresAt: null,
    sessionGlobalAssistant: null,
    ...overrides,
  };
}

const personal = account('personal');
const legacy = account('legacy', { ownerKind: 'agent_page', ownerUserId: null, ownerAgentPageId: imago.pageId, ownerDriveId: imago.driveId, tenantId: 'drive:home' });

function setup() {
  const rows = [personal, legacy, account('revoked', { status: 'revoked' }), account('pending', { credentialVersion: 0 })];
  const execute = vi.fn<AccountAuthorityDeps['plane']['execute']>().mockResolvedValue({ ok: false, reason: 'plane_unavailable' });
  const describeAccount = vi.fn<AccountAuthorityDeps['plane']['describe']>();
  const oauthExchange = vi.fn<AccountAuthorityDeps['plane']['oauthExchange']>();
  const revoke = vi.fn<AccountAuthorityDeps['plane']['revoke']>().mockResolvedValue({ ok: true, revokedAt: now });
  const usage = vi.fn<AccountAuthorityDeps['plane']['usage']>().mockResolvedValue({ ok: true, usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 });
  const captureKey = vi.fn<AccountAuthorityDeps['plane']['captureKey']>().mockResolvedValue({ ok: false, reason: 'plane_unavailable' });
  const erase = vi.fn<AccountAuthorityDeps['plane']['delete']>().mockResolvedValue({ ok: true, removed: true, upstream: 'not_attempted' });
  const facts = {
    findImago: vi.fn<AccountAuthorityDeps['facts']['findImago']>(async (filter) =>
      ('pageId' in filter ? filter.pageId === imago.pageId : filter.userId === imago.userId) ? imago : null,
    ),
    pageDrive: vi.fn(async () => imago.driveId),
    pagePermission: vi.fn<AccountAuthorityDeps['facts']['pagePermission']>().mockResolvedValue('edit'),
    driveRole: vi.fn<AccountAuthorityDeps['facts']['driveRole']>().mockResolvedValue('OWNER'),
    isAgentPage: vi.fn(async () => true),
    driveConsenters: vi.fn(async () => []),
  };
  const accounts = {
    find: vi.fn(async (id: string) => rows.find((row) => row.id === id) ?? null),
    listForUser: vi.fn(async (id: string) => rows.filter((row) => row.ownerUserId === id)),
    listForAgentPage: vi.fn(async (id: string) => rows.filter((row) => row.ownerAgentPageId === id)),
    listBoundForUserOnPage: vi.fn(async () => []),
    boundAgentPageIds: vi.fn<AccountAuthorityDeps['accounts']['boundAgentPageIds']>().mockResolvedValue([]),
    openApprovals: vi.fn<AccountAuthorityDeps['accounts']['openApprovals']>().mockResolvedValue([]),
    activeDelegation: vi.fn<AccountAuthorityDeps['accounts']['activeDelegation']>().mockResolvedValue(null),
    consumeApproval: vi.fn(async () => true),
    findLiveSession: vi.fn<AccountAuthorityDeps['accounts']['findLiveSession']>().mockResolvedValue(null),
    restoreOAuthCredential: vi.fn(),
    markRevoked: vi.fn(),
    insert: vi.fn(),
    remove: vi.fn(),
  };
  const authority = createAccountAuthority({
    accounts: accounts as unknown as AccountAuthorityDeps['accounts'],
    facts,
    plane: { execute, describe: describeAccount, oauthExchange, revoke, usage, captureKey, delete: erase } as unknown as AccountAuthorityDeps['plane'],
    authorityKey: { keyId: 'test-key', publicKey: new Uint8Array(), sign: () => new Uint8Array(64) },
    presenterKeyId: 'presenter' as PresenterKeyId,
    registry: [],
    consentKey: null,
    lockAccount: async (_id, fn) => ({ acquired: true, result: await fn() }),
    modelKeyCleanup: { clear: async () => {}, record: async () => {} },
    hash: (bytes) => createHash('sha3-256').update(bytes).digest('hex'),
    now: () => now,
  });
  return { authority, accounts, execute, facts, rows, describeAccount, oauthExchange, revoke, erase };
}

describe('Imago credentials', () => {
  it('only erases the rejected saved sign-in for this login, person and assistant', async () => {
    const { authority, accounts, rows, erase } = setup();
    const imagoSignIn = account('imago-sign-in', { kind: 'session', loginAccountId: 'shared-login', sessionUserId: actor.userId, sessionAgentPageId: imago.pageId, sessionGlobalAssistant: false });
    const classicSignIn = account('classic-sign-in', { ...imagoSignIn, id: 'classic-sign-in', sessionAgentPageId: null, sessionGlobalAssistant: true });
    rows.push(imagoSignIn, classicSignIn);
    accounts.markRevoked.mockResolvedValue({ ...imagoSignIn, status: 'revoked' });
    const request = { actor, caller, loginAccountId: 'shared-login' };
    expect(await authority.invalidateRestoredSession({ ...request, sessionAccountId: classicSignIn.id })).toBe(false);
    expect(await authority.invalidateRestoredSession({ ...request, loginAccountId: 'other', sessionAccountId: imagoSignIn.id })).toBe(false);
    expect(await authority.invalidateRestoredSession({ ...request, sessionAccountId: imagoSignIn.id })).toBe(true);
    expect(accounts.markRevoked.mock.calls).toEqual([[{ id: imagoSignIn.id, at: now }]]);
    expect(erase.mock.calls).toEqual([[{ ref: { tenantId: imagoSignIn.tenantId, accountId: imagoSignIn.id, kind: 'session' } }]]);
  });

  it('reconnects an expired legacy Google account in place using its stored scopes and policy', async () => {
    const { authority, accounts, rows, describeAccount, oauthExchange } = setup();
    const scopes = ['https://www.googleapis.com/auth/gmail.readonly'];
    const row = {
      ...legacy, id: 'google-legacy', kind: 'oauth2', providerSlug: 'google', status: 'needs_reauth',
      name: 'Inbox (owner@example.com)', policyVersion: 5, allowedOrigins: ['https://gmail.googleapis.com:443'],
      approvalPolicy: {
        scope: { origins: ['https://gmail.googleapis.com:443'], operations: [{ class: 'read', name: '*' }], resources: [] },
        trigger: 'unknown_and_irreversible', duration: null, limits: { maxUsesPerHour: 10, maxBytesOut: 100_000, maxConcurrent: 2 }, approver: actor.userId,
      },
    } satisfies AgentAccountRecord;
    rows.push(row);
    const consenters = { kind: 'pinned' as const, userIds: [caller.actingHumanUserId] };
    describeAccount.mockResolvedValue({ ok: true, policyVersion: 5, consenters, revoked: false, oauth: { version: 2, scopes, hasGoogleIdentity: true } });
    oauthExchange.mockResolvedValue({ ok: true, version: 3, email: 'owner@example.com', scopes });
    accounts.restoreOAuthCredential.mockResolvedValue({ ...row, credentialVersion: 3, status: 'active' });
    const target = { reconnectAccountId: row.id };
    const callback = { ...target, code: 'code', codeVerifier: 'verifier', redirectUri: 'https://example.com/callback' };
    expect(await authority.prepareOAuthEnrollment({ actor, ...target })).toEqual({ ok: true, requestedScopes: ['openid', 'email', ...scopes] });
    expect(await authority.completeOAuthEnrollment({ actor, ...callback })).toMatchObject({ ok: true, account: { id: row.id, ownerKind: 'agent_page', status: 'active' } });
    expect(oauthExchange).toHaveBeenCalledWith(expect.objectContaining({
      ref: { tenantId: row.tenantId, accountId: row.id, kind: 'oauth2' },
      reconnect: { expectedVersion: 2 },
      consenters,
      scope: expect.objectContaining({ approvalPolicy: row.approvalPolicy, boundAgentPageIds: [imago.pageId] }),
    }));
    expect(accounts.restoreOAuthCredential).toHaveBeenCalledWith(expect.objectContaining({ id: row.id, expectedVersion: 1, expectedPolicyVersion: 5, version: 3 }));
    oauthExchange.mockClear();
    expect(await authority.completeOAuthEnrollment({ actor: credentialActor('visitor', null), ...callback })).toEqual({ ok: false, reason: 'forbidden' });
    rows.splice(rows.indexOf(row), 1, { ...row, status: 'revoked' });
    expect(await authority.completeOAuthEnrollment({ actor, ...callback })).toEqual({ ok: false, reason: 'forbidden' });
    expect(oauthExchange).not.toHaveBeenCalled();
  });

  it('lets only the Imago owner revoke an expired legacy Google credential', async () => {
    const { authority, accounts, rows, revoke } = setup();
    const row = { ...legacy, id: 'google-legacy', kind: 'oauth2', providerSlug: 'google', status: 'needs_reauth' } as const;
    rows.push(row);
    accounts.markRevoked.mockResolvedValue({ ...row, status: 'revoked' });
    expect(await authority.revokeAccount({ actor: credentialActor('drive-admin', null), accountId: row.id })).toEqual({ ok: false, reason: 'account_unavailable' });
    expect(revoke).not.toHaveBeenCalled();
    expect(await authority.revokeAccount({ actor, accountId: row.id })).toMatchObject({ ok: true, account: { id: row.id, status: 'revoked' } });
  });

  it('recovers a truncated label only when the vault holds verified Google identity evidence', async () => {
    const { authority, rows, describeAccount } = setup();
    const row = {
      ...legacy, id: 'truncated-google', kind: 'oauth2', providerSlug: 'google', status: 'needs_reauth',
      name: `${'x'.repeat(100)} (${'y'.repeat(98)}`,
    } satisfies AgentAccountRecord;
    rows.push(row);
    const options = { actor, reconnectAccountId: row.id };
    const scopes = ['https://www.googleapis.com/auth/gmail.readonly'];
    const described = {
      ok: true, policyVersion: row.policyVersion, consenters: { kind: 'pinned', userIds: [caller.actingHumanUserId] },
      revoked: false, oauth: { version: 1, scopes },
    } satisfies Awaited<ReturnType<AccountAuthorityDeps['plane']['describe']>>;
    describeAccount.mockResolvedValue(described);
    expect(await authority.prepareOAuthEnrollment(options)).toEqual({ ok: false, reason: 'legacy_identity_unavailable' });
    describeAccount.mockResolvedValue({
      ...described, oauth: { ...described.oauth, hasGoogleIdentity: true },
    });
    expect(await authority.prepareOAuthEnrollment(options)).toEqual({ ok: true, requestedScopes: ['openid', 'email', ...scopes] });
  });

  it('lists only ready personal and usable legacy accounts for the owner', async () => {
    const { authority, facts, accounts } = setup();
    const owner = { kind: 'imago', agentPageId: imago.pageId } as const;
    const ids = async () => (await authority.listAccounts({ actor, owner }))?.map(({ id }) => id);
    expect(await ids()).toEqual(['personal', 'legacy']);
    facts.pagePermission.mockResolvedValue('view');
    expect(await ids()).toEqual(['personal']);

    accounts.listForUser.mockClear();
    expect(await authority.listAccounts({ actor: credentialActor('visitor', null), owner })).toBeNull();
    expect(await authority.listAccounts({ actor, owner: { ...owner, agentPageId: 'custom' } })).toBeNull();
    expect(accounts.listForUser).not.toHaveBeenCalled();

    facts.pagePermission.mockResolvedValue('edit');
    const allowed = await authority.listAccounts({ actor, owner, allowedDriveIds: [imago.driveId] });
    expect(allowed?.map(({ id }) => id)).toEqual(['legacy']);
  });

  it('keeps legacy accounts manageable under their original ownership and blocks new page-owned enrollment', async () => {
    const { authority, facts } = setup();
    expect(await authority.listManagedImagoAccounts({ actor })).toMatchObject({ pageId: imago.pageId, accounts: [{ id: legacy.id, ownerKind: 'agent_page' }] });
    facts.driveRole.mockResolvedValue('MEMBER');
    expect(await authority.listManagedImagoAccounts({ actor })).toEqual({ pageId: imago.pageId, accounts: [] });
    const blocked = await authority.prepareOAuthEnrollment({
      actor, owner: { kind: 'agent_page', agentPageId: imago.pageId },
      input: { name: 'Calendar', services: ['calendar'], ownership: 'dedicated', acknowledged: false, autoApproveReads: false },
    });
    expect(blocked).toEqual({ ok: false, reason: 'forbidden' });
  });

  it('requires approval then issues the same personal grant as Classic and leaves legacy grants page-bound', async () => {
    const { authority, accounts, execute } = setup();
    for (const row of [personal, legacy]) {
      const input = { actor, caller, accountId: row.id, request };
      const pending = await authority.requestOperation(input);
      if (pending.ok || pending.reason !== 'approval_required') throw new Error('Expected an approval request');
      expect(execute).not.toHaveBeenCalled();
      const approvalId = `approval-${row.id}` as ApprovalId;
      accounts.openApprovals.mockResolvedValueOnce([{
        approvalId, accountId: row.id, requestDigest: pending.digest, expiresAt: now + 60_000, consumed: false, steppedUp: true,
      }]);
      await authority.requestOperation(input);
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({
        grant: expect.objectContaining({ approvalId, accountId: row.id, agentPageId: row.ownerAgentPageId, tenantId: row.tenantId }),
      }));
      execute.mockClear();
    }
  });

  it('honors revocation, drive scope, and the explicit binding required by custom agents', async () => {
    const { authority, accounts } = setup();
    const use = (run: AuthorizeCaller, accountId: string, by = actor) => authority.requestOperation({ actor: by, caller: run, accountId, request });
    const unavailable = { ok: false, reason: 'account_unavailable' };
    expect(await use(caller, 'revoked')).toEqual(unavailable);
    expect(await use({ ...caller, callerCeiling: { allowedDriveIds: ['home'], originatingMcpTokenId: null } }, personal.id)).toEqual(unavailable);
    expect(await use({ ...caller, sessionId: null }, personal.id)).toEqual(unavailable);
    expect(await use({ ...caller, agentPageId: null }, legacy.id)).toEqual(unavailable);

    const custom = { ...caller, agentPageId: 'custom' as AgentPageId };
    expect(await use(custom, personal.id)).toEqual(unavailable);
    accounts.boundAgentPageIds.mockResolvedValue([custom.agentPageId]);
    expect(await use(custom, personal.id)).toMatchObject({ ok: false, reason: 'approval_required' });
    const visitor = 'visitor' as UserId;
    expect(await use({ ...caller, actorUserId: visitor, actingHumanUserId: visitor }, legacy.id, credentialActor(visitor, null))).toEqual({ ok: false, reason: 'refused' });
  });

  it('never looks up a Classic sign-in or its standing approval from an Imago turn', async () => {
    const { authority, accounts, rows } = setup();
    rows.push(account('login', { kind: 'password' }));
    const site = 'https://api.example.com:443' as CanonicalOrigin;
    accounts.findLiveSession.mockImplementation(async ({ agentPageId }) => agentPageId === null
      ? account('classic-sign-in', {
          kind: 'session', loginAccountId: 'login', sessionUserId: actor.userId, sessionGlobalAssistant: true,
          sessionExpiresAt: new Date(now + 60_000),
          approvalPolicy: sessionApprovalPolicyFor({ allowedOrigins: [site], until: now + 60_000, approver: caller.actingHumanUserId }),
        })
      : null);
    const prepareSeal = vi.fn(async () => null);
    const input = { actor, loginAccountId: 'login', origin: site, prepareSeal };
    const result = await authority.requestSessionRestore({ ...input, caller });
    expect(result).toEqual({ ok: false, reason: 'no_saved_session' });
    expect(accounts.findLiveSession.mock.calls.map(([input]) => input.agentPageId)).toEqual([imago.pageId]);
    expect(prepareSeal).not.toHaveBeenCalled();
    await authority.requestSessionRestore({ ...input, caller: { ...caller, agentPageId: null } });
    expect(prepareSeal).toHaveBeenCalledOnce();
  });

  it('binds newly captured personal sign-ins and their standing policies to Imago', async () => {
    const { authority, accounts, rows } = setup();
    rows.push(account('login', {
      kind: 'password', sessionPolicy: { maxAgeDays: 7, reuseWithoutAsking: true, setByUserId: actor.userId },
    }));
    accounts.insert.mockResolvedValue(account('imago-sign-in', { kind: 'session', loginAccountId: 'login', sessionAgentPageId: imago.pageId }));
    await authority.saveBrowserSession({ actor, caller, loginAccountId: 'login', capture: async () => null });
    expect(accounts.insert).toHaveBeenCalledWith(expect.objectContaining({
      draft: expect.objectContaining({ savedSession: expect.objectContaining({ sessionUserId: actor.userId, sessionAgentPageId: imago.pageId }) }),
      approvalPolicy: expect.objectContaining({ trigger: 'irreversible_only', approver: actor.userId }),
    }));
  });
});
