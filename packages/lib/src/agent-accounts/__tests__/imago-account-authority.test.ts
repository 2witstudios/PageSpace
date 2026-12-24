import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AccountId, AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import { credentialActor } from '../../permissions/access-actor';
import { createAccountAuthority, type AccountAuthorityDeps, type AccountOwnerTarget } from '../account-authority-executor';
import type { ApprovalScope } from '../approval';
import type { AuthorizeCaller } from '../authorize';
import type { AgentPageId, ApprovalId, ConversationId, DelegationId, PresenterKeyId, RunId, SessionId, UserId } from '../grant';
import type { CanonicalOrigin } from '../canonical-request';
import { MODEL_KEY_PROVIDER_SLUG } from '../inference/model-key';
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
const legacyGoogle = { ...legacy, id: 'legacy-google', kind: 'oauth2', providerSlug: 'google', status: 'needs_reauth' } satisfies AgentAccountRecord;
const gmailScope = 'https://www.googleapis.com/auth/gmail.readonly';
const storedGoogle = {
  ok: true, revoked: false, policyVersion: legacyGoogle.policyVersion,
  consenters: { kind: 'pinned', userIds: [caller.actingHumanUserId] },
  oauth: { version: legacyGoogle.credentialVersion, scopes: [gmailScope], hasGoogleIdentity: true },
} satisfies Awaited<ReturnType<AccountAuthorityDeps['plane']['describe']>>;
const callback = { code: 'code', codeVerifier: 'verifier', redirectUri: 'https://example.com/callback' };
const freshInput = { name: 'Inbox', services: ['gmail.read'], ownership: 'dedicated', acknowledged: false, autoApproveReads: false } as const;

function setup(lockAccount: AccountAuthorityDeps['lockAccount'] = async (_id, fn) => ({ acquired: true, result: await fn() })) {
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
    pageDrive: vi.fn<AccountAuthorityDeps['facts']['pageDrive']>().mockResolvedValue(imago.driveId),
    pagePermission: vi.fn<AccountAuthorityDeps['facts']['pagePermission']>().mockResolvedValue('edit'),
    driveRole: vi.fn<AccountAuthorityDeps['facts']['driveRole']>().mockResolvedValue('OWNER'),
    isAgentPage: vi.fn(async () => true),
    driveConsenters: vi.fn<AccountAuthorityDeps['facts']['driveConsenters']>().mockResolvedValue([]),
  };
  const accounts = {
    find: vi.fn(async (id: string) => rows.find((row) => row.id === id) ?? null),
    listForUser: vi.fn(async (id: string) => rows.filter((row) => row.ownerUserId === id)),
    listForAgentPage: vi.fn(async (id: string) => rows.filter((row) => row.ownerAgentPageId === id)),
    listBoundForUserOnPage: vi.fn<AccountAuthorityDeps['accounts']['listBoundForUserOnPage']>().mockResolvedValue([]),
    boundAgentPageIds: vi.fn<AccountAuthorityDeps['accounts']['boundAgentPageIds']>().mockResolvedValue([]),
    openApprovals: vi.fn<AccountAuthorityDeps['accounts']['openApprovals']>().mockResolvedValue([]),
    activeDelegation: vi.fn<AccountAuthorityDeps['accounts']['activeDelegation']>().mockResolvedValue(null),
    consumeApproval: vi.fn(async () => true),
    findLiveSession: vi.fn<AccountAuthorityDeps['accounts']['findLiveSession']>().mockResolvedValue(null),
    restoreOAuthCredential: vi.fn(),
    markRevoked: vi.fn(),
    markErasePending: vi.fn(),
    setName: vi.fn(),
    setCredentialVersion: vi.fn(),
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
    lockAccount,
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

describe('Legacy Imago Google recovery', () => {
  it.each([
    ['an absent account', null],
    ['a personal account', { ownerKind: 'user' }],
    ['a missing originating page', { ownerAgentPageId: null }],
    ['an ordinary agent page', { ownerAgentPageId: 'custom' }],
    ['another provider', { providerSlug: 'other' }],
    ['another account type', { kind: 'api_key' }],
    ['an active account', { status: 'active' }],
    ['a revoked account', { status: 'revoked' }],
    ['a never-provisioned account', { credentialVersion: 0 }],
  ] satisfies [string, Partial<AgentAccountRecord> | null][])('refuses recovery for %s before consulting the plane', async (_label, row) => {
    const { authority, rows, describeAccount } = setup();
    if (row !== null) rows.push({ ...legacyGoogle, ...row });
    expect(await authority.prepareOAuthEnrollment({ actor, reconnectAccountId: legacyGoogle.id })).toEqual({ ok: false, reason: 'forbidden' });
    expect(describeAccount).not.toHaveBeenCalled();
  });

  it('requires the Imago owner to retain management permission', async () => {
    const { authority, rows, facts, describeAccount, revoke } = setup();
    rows.push(legacyGoogle);
    facts.driveRole.mockResolvedValue('MEMBER');
    expect(await authority.prepareOAuthEnrollment({ actor, reconnectAccountId: legacyGoogle.id })).toEqual({ ok: false, reason: 'forbidden' });
    expect(await authority.revokeAccount({ actor, accountId: legacyGoogle.id })).toEqual({ ok: false, reason: 'account_unavailable' });
    expect(describeAccount).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it.each([
    ['the vault credential is revoked', { ...storedGoogle, revoked: true }, 'store_refused'],
    ['consent changed to owner-based', { ...storedGoogle, consenters: { kind: 'owner' } }, 'store_refused'],
    ['the original consenter is absent', { ...storedGoogle, consenters: { kind: 'pinned', userIds: ['other' as UserId] } }, 'store_refused'],
    ['the policy versions differ', { ...storedGoogle, policyVersion: 2 }, 'store_refused'],
    ['OAuth metadata is missing', { ...storedGoogle, oauth: undefined }, 'store_refused'],
    ['the plane is behind the Web credential version', { ...storedGoogle, oauth: { ...storedGoogle.oauth, version: 0 } }, 'store_refused'],
    ['only identity scopes remain', { ...storedGoogle, oauth: { ...storedGoogle.oauth, scopes: ['openid', 'email'] } }, 'store_refused'],
    ['a service scope is outside the supported set', { ...storedGoogle, oauth: { ...storedGoogle.oauth, scopes: [gmailScope, 'https://www.googleapis.com/auth/youtube'] } }, 'store_refused'],
    ['the plane is unavailable', { ok: false, reason: 'store_unavailable' }, 'plane_unavailable'],
  ] satisfies [string, Awaited<ReturnType<AccountAuthorityDeps['plane']['describe']>>, string][])('does not exchange a callback when %s', async (_label, description, reason) => {
    const { authority, rows, describeAccount, oauthExchange, accounts } = setup();
    rows.push(legacyGoogle);
    describeAccount.mockResolvedValue(description);
    const target = { actor, reconnectAccountId: legacyGoogle.id };
    expect(await authority.prepareOAuthEnrollment(target)).toEqual({ ok: false, reason });
    expect(await authority.completeOAuthEnrollment({ ...target, ...callback })).toEqual({ ok: false, reason });
    expect(oauthExchange).not.toHaveBeenCalled();
    expect(accounts.restoreOAuthCredential).not.toHaveBeenCalled();
  });

  it('accepts the stored Google identity-scope aliases without requesting any additional service', async () => {
    const { authority, rows, describeAccount } = setup();
    rows.push(legacyGoogle);
    describeAccount.mockResolvedValue({
      ...storedGoogle,
      oauth: { ...storedGoogle.oauth, scopes: ['openid', 'email', 'https://www.googleapis.com/auth/userinfo.email', gmailScope] },
    });
    expect(await authority.prepareOAuthEnrollment({ actor, reconnectAccountId: legacyGoogle.id }))
      .toEqual({ ok: true, requestedScopes: ['openid', 'email', gmailScope] });
  });

  it('leaves the OAuth code untouched when another update holds the account lock', async () => {
    const { authority, rows, describeAccount, oauthExchange } = setup(async () => ({ acquired: false, reason: 'busy' }));
    rows.push(legacyGoogle);
    expect(await authority.completeOAuthEnrollment({ actor, reconnectAccountId: legacyGoogle.id, ...callback }))
      .toEqual({ ok: false, reason: 'store_refused' });
    expect(describeAccount).not.toHaveBeenCalled();
    expect(oauthExchange).not.toHaveBeenCalled();
  });

  it.each(['before exchange', 'during exchange', 'during Web update'] as const)(
    'leaves the legacy reference intact if a concurrent change wins %s',
    async (stage) => {
      const lock = new AbortController();
      const { authority, rows, describeAccount, oauthExchange, accounts, erase } = setup(
        async (_id, run) => ({ acquired: true, result: await run(lock.signal) }),
      );
      rows.push(legacyGoogle);
      describeAccount.mockResolvedValue(storedGoogle);
      accounts.boundAgentPageIds.mockImplementation(async () => {
        if (stage === 'before exchange') lock.abort();
        return [];
      });
      oauthExchange.mockImplementation(async () => {
        if (stage === 'during exchange') lock.abort();
        return { ok: true, version: 2, email: 'owner@example.com', scopes: [gmailScope] };
      });
      accounts.restoreOAuthCredential.mockResolvedValue(null);
      expect(await authority.completeOAuthEnrollment({ actor, reconnectAccountId: legacyGoogle.id, ...callback }))
        .toEqual({ ok: false, reason: 'store_refused' });
      expect(oauthExchange).toHaveBeenCalledTimes(stage === 'before exchange' ? 0 : 1);
      if (stage === 'during Web update') {
        expect(accounts.restoreOAuthCredential).toHaveBeenCalledWith({
          id: legacyGoogle.id, expectedPolicyVersion: legacyGoogle.policyVersion, expectedVersion: 1, version: 2, at: now,
        });
      } else {
        expect(accounts.restoreOAuthCredential).not.toHaveBeenCalled();
      }
      expect(accounts.remove).not.toHaveBeenCalled();
      expect(erase).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['plane_unavailable', { ok: false, reason: 'plane_unavailable' }],
    ['identity_refused', { ok: false, reason: 'provider_refused', detail: 'identity_refused' }],
  ] as const)('keeps the legacy account recoverable on %s', async (reason, refusal) => {
    const { authority, rows, describeAccount, oauthExchange, accounts, erase } = setup();
    rows.push(legacyGoogle);
    describeAccount.mockResolvedValue(storedGoogle);
    oauthExchange.mockResolvedValue({ ok: false, reason });
    expect(await authority.completeOAuthEnrollment({ actor, reconnectAccountId: legacyGoogle.id, ...callback })).toEqual(refusal);
    expect(accounts.restoreOAuthCredential).not.toHaveBeenCalled();
    expect(accounts.insert).not.toHaveBeenCalled();
    expect(accounts.remove).not.toHaveBeenCalled();
    expect(erase).not.toHaveBeenCalled();
  });

  it.each(['plane_unavailable', 'not_found'] as const)('handles %s when revoking an expired legacy credential', async (reason) => {
    const { authority, rows, accounts, revoke } = setup();
    rows.push(legacyGoogle);
    revoke.mockResolvedValue({ ok: false, reason });
    accounts.markRevoked.mockResolvedValue({ ...legacyGoogle, status: 'revoked' });
    const result = await authority.revokeAccount({ actor, accountId: legacyGoogle.id });
    if (reason === 'plane_unavailable') {
      expect(result).toEqual({ ok: false, reason });
      expect(accounts.markRevoked).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ ok: true, account: { id: legacyGoogle.id, status: 'revoked' } });
      expect(accounts.markRevoked).toHaveBeenCalledWith({ id: legacyGoogle.id, at: now });
    }
  });

  it('preserves the ordinary drive admin’s permission to revoke a custom page’s Google credential', async () => {
    const { authority, rows, facts, accounts, revoke } = setup();
    const row = { ...legacyGoogle, id: 'ordinary-google', ownerAgentPageId: 'custom' };
    rows.push(row);
    facts.driveRole.mockResolvedValue('ADMIN');
    accounts.markRevoked.mockResolvedValue({ ...row, status: 'revoked' });
    expect(await authority.revokeAccount({ actor: credentialActor('drive-admin', null), accountId: row.id }))
      .toMatchObject({ ok: true, account: { id: row.id, status: 'revoked' } });
    expect(revoke).toHaveBeenCalledWith({ ref: { tenantId: row.tenantId, accountId: row.id, kind: 'oauth2' } });
  });

  it('reports an unavailable legacy account if the Web row disappears during revoke', async () => {
    const { authority, rows, accounts, revoke } = setup();
    rows.push(legacyGoogle);
    accounts.markRevoked.mockResolvedValue(null);
    expect(await authority.revokeAccount({ actor, accountId: legacyGoogle.id })).toEqual({ ok: false, reason: 'account_unavailable' });
    expect(revoke).toHaveBeenCalledOnce();
  });

  it('records a pending legacy erase when the owner revokes during uncertain provisioning', async () => {
    const { authority, rows, accounts, erase, revoke } = setup();
    const pending = { ...legacyGoogle, status: 'active', credentialVersion: 0 } as const;
    const revoked = { ...pending, status: 'revoked' } as const;
    rows.push(pending);
    accounts.markRevoked.mockImplementation(async () => {
      rows[rows.indexOf(pending)] = revoked;
      return revoked;
    });
    erase.mockResolvedValue({ ok: false, reason: 'plane_unavailable' });
    expect(await authority.revokeAccount({ actor, accountId: pending.id })).toMatchObject({ ok: true, account: { status: 'revoked' } });
    expect(accounts.markRevoked.mock.invocationCallOrder[0]).toBeLessThan(erase.mock.invocationCallOrder[0]);
    expect(revoke).toHaveBeenCalledOnce();
    expect(accounts.markErasePending).toHaveBeenCalledWith({ id: pending.id, at: now });
  });

  it('finishes revoking a never-provisioned legacy row when the vault has nothing to erase', async () => {
    const { authority, rows, accounts, erase, revoke } = setup();
    const pending = { ...legacyGoogle, status: 'active', credentialVersion: 0 } as const;
    rows.push(pending);
    accounts.markRevoked.mockResolvedValue({ ...pending, status: 'revoked' });
    erase.mockResolvedValue({ ok: false, reason: 'not_found' });
    expect(await authority.revokeAccount({ actor, accountId: pending.id })).toMatchObject({
      ok: true, account: { id: pending.id, status: 'revoked' },
    });
    expect(erase).toHaveBeenCalledOnce();
    expect(revoke).not.toHaveBeenCalled();
    expect(accounts.markErasePending).not.toHaveBeenCalled();
  });

  it('does not erase pending material if the Web row disappears before it can be marked revoked', async () => {
    const { authority, rows, accounts, erase } = setup();
    rows.push({ ...legacyGoogle, status: 'active', credentialVersion: 0 });
    accounts.markRevoked.mockResolvedValue(null);
    expect(await authority.revokeAccount({ actor, accountId: legacyGoogle.id })).toEqual({ ok: false, reason: 'account_unavailable' });
    expect(erase).not.toHaveBeenCalled();
  });
});

describe('Google enrollment ownership', () => {
  it('requires the same owner authorization at the OAuth start and callback', async () => {
    const { authority, facts, accounts, oauthExchange } = setup();
    const builtIn = { kind: 'agent_page', agentPageId: imago.pageId } as const;
    const ordinary = { kind: 'agent_page', agentPageId: 'custom' } as const;
    async function expectRefusal(owner: AccountOwnerTarget, reason: string) {
      const target = { actor, owner, input: freshInput };
      expect(await authority.prepareOAuthEnrollment(target)).toEqual({ ok: false, reason });
      expect(await authority.completeOAuthEnrollment({ ...target, ...callback })).toEqual({ ok: false, reason });
    }
    await expectRefusal(builtIn, 'forbidden');
    facts.pageDrive.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expectRefusal(ordinary, 'owner_not_found');
    facts.driveRole.mockResolvedValue('MEMBER');
    await expectRefusal(ordinary, 'forbidden');
    facts.driveRole.mockResolvedValue('OWNER');
    const invalid = { actor, owner: ordinary, input: { ...freshInput, services: [] } };
    expect(await authority.prepareOAuthEnrollment(invalid)).toEqual({ ok: false, reason: 'services_empty' });
    expect(await authority.completeOAuthEnrollment({ ...invalid, ...callback })).toEqual({ ok: false, reason: 'services_empty' });
    expect(accounts.insert).not.toHaveBeenCalled();
    expect(oauthExchange).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'user' }, 'user:owner', { kind: 'owner' }],
    [{ kind: 'agent_page', agentPageId: 'custom' }, 'drive:home', { kind: 'pinned', userIds: [actor.userId] }],
  ] as const)('enrolls a new Google credential with the %j owner and consent boundary', async (owner, tenantId, consenters) => {
    const { authority, rows, accounts, facts, oauthExchange } = setup();
    const row = owner.kind === 'user'
      ? account('new-google', { kind: 'oauth2', providerSlug: 'google' })
      : { ...legacyGoogle, id: 'new-google', ownerAgentPageId: owner.agentPageId, status: 'active' } as const;
    facts.driveConsenters.mockResolvedValue([caller.actingHumanUserId]);
    accounts.insert.mockResolvedValue({ ...row, credentialVersion: 0 });
    rows.push(row);
    oauthExchange.mockResolvedValue({ ok: true, email: 'owner@example.com', scopes: [gmailScope], version: 1 });
    const target = { actor, owner, input: freshInput };
    expect(await authority.prepareOAuthEnrollment(target)).toEqual({ ok: true, requestedScopes: ['email', gmailScope, 'openid'] });
    expect(await authority.completeOAuthEnrollment({ ...target, ...callback })).toMatchObject({
      ok: true, account: { id: row.id, ownerKind: owner.kind }, email: 'owner@example.com',
    });
    const persistedOwner = owner.kind === 'user'
      ? { kind: 'user', userId: actor.userId }
      : { ...owner, driveId: imago.driveId };
    expect(accounts.insert).toHaveBeenCalledWith(expect.objectContaining({ owner: persistedOwner, tenantId, approvalPolicy: null }));
    expect(oauthExchange).toHaveBeenCalledWith(expect.objectContaining({
      ref: { tenantId, accountId: row.id, kind: 'oauth2' }, consenters, requestedScopes: ['email', gmailScope, 'openid'],
    }));
    expect(accounts.setName).toHaveBeenCalledWith({ id: row.id, name: 'Inbox (owner@example.com)' });
    expect(accounts.setCredentialVersion).toHaveBeenCalledWith({ id: row.id, version: 1 });
  });

  it.each([
    ['exchange_refused', { ok: false, reason: 'provider_refused', detail: 'exchange_refused' }, true],
    ['store_unavailable', { ok: false, reason: 'store_refused' }, false],
    ['write_unverified', { ok: false, reason: 'store_refused' }, false],
    ['lock_unavailable', { ok: false, reason: 'store_refused' }, false],
    ['plane_unavailable', { ok: false, reason: 'plane_unavailable' }, false],
  ] as const)('retains a revocable record only when a new Google exchange could have stored credentials on %s', async (reason, result, removed) => {
    const { authority, accounts, oauthExchange } = setup();
    const row = account('new-google', { kind: 'oauth2', providerSlug: 'google', credentialVersion: 0 });
    accounts.insert.mockResolvedValue(row);
    oauthExchange.mockResolvedValue({ ok: false, reason });
    expect(await authority.completeOAuthEnrollment({ actor, owner: { kind: 'user' }, input: freshInput, ...callback })).toEqual(result);
    expect(accounts.remove.mock.calls).toEqual(removed ? [[row.id]] : []);
    expect(accounts.setCredentialVersion).not.toHaveBeenCalled();
  });

  it('does not resurrect or leave vault material for a freshly enrolled credential revoked during OAuth exchange', async () => {
    const { authority, rows, accounts, oauthExchange, erase } = setup();
    const revoked = account('new-google', { kind: 'oauth2', providerSlug: 'google', status: 'revoked', credentialVersion: 0 });
    accounts.insert.mockResolvedValue({ ...revoked, status: 'active' });
    oauthExchange.mockImplementation(async () => {
      rows.push(revoked);
      return { ok: true, email: 'owner@example.com', scopes: [gmailScope], version: 1 };
    });
    expect(await authority.completeOAuthEnrollment({ actor, owner: { kind: 'user' }, input: freshInput, ...callback })).toEqual({ ok: false, reason: 'store_refused' });
    expect(erase).toHaveBeenCalledWith({ ref: { tenantId: revoked.tenantId, accountId: revoked.id, kind: 'oauth2' } });
  });
});

describe('Imago account boundaries', () => {
  it('does not read inventories without page visibility, an in-scope home drive, or a built-in page', async () => {
    const { authority, facts, accounts } = setup();
    const owner = { kind: 'imago', agentPageId: imago.pageId } as const;
    expect(await authority.listAccounts({ actor, owner, allowedDriveIds: ['another-drive'] })).toBeNull();
    facts.pagePermission.mockResolvedValue('none');
    expect(await authority.listAccounts({ actor, owner })).toBeNull();
    expect(await authority.listManagedImagoAccounts({ actor: credentialActor('visitor', null) })).toBeNull();
    expect(accounts.listForUser).not.toHaveBeenCalled();
    expect(accounts.listForAgentPage).not.toHaveBeenCalled();
  });

  it('filters old-drive legacy accounts, model keys and saved sign-ins, and checks actual account standing', async () => {
    const { authority, facts, rows, accounts } = setup();
    const login = account('login', { kind: 'password' });
    const hidden = { providerSlug: MODEL_KEY_PROVIDER_SLUG };
    const saved = { kind: 'session', loginAccountId: login.id } as const;
    rows.push(
      login, account('model-key', hidden), account('saved', saved), account('moved', { ...legacy, id: 'moved', ownerDriveId: 'old-drive' }),
      account('legacy-model-key', { ...legacy, ...hidden, id: 'legacy-model-key' }),
      account('legacy-saved', { ...legacy, ...saved, id: 'legacy-saved' }),
    );
    facts.driveRole.mockResolvedValue(null);
    const visible = await authority.listAccounts({ actor, owner: { kind: 'imago', agentPageId: imago.pageId } });
    expect(visible?.map(({ id }) => id)).toEqual(['personal', login.id]);
    expect(accounts.findLiveSession.mock.calls).toEqual([[{ loginAccountId: login.id, userId: actor.userId, agentPageId: imago.pageId, now }]]);
    await authority.listAccounts({ actor, owner: { kind: 'user' } });
    expect(accounts.findLiveSession).toHaveBeenLastCalledWith({ loginAccountId: login.id, userId: actor.userId, agentPageId: undefined, now });
    facts.driveRole.mockImplementation(async ({ driveId }) => driveId === imago.driveId ? 'OWNER' : null);
    expect(await authority.listManagedImagoAccounts({ actor })).toMatchObject({ pageId: imago.pageId, accounts: [{ id: legacy.id }] });
  });

  it('preserves ordinary agent inventory rules for unbound personal accounts and accounts from a previous drive', async () => {
    const { authority, facts, accounts, rows } = setup();
    const owner = { kind: 'agent_page', agentPageId: 'custom' } as const;
    const owned = { ...legacy, id: 'custom-owned', ownerAgentPageId: owner.agentPageId };
    const attached = account('custom-attached');
    rows.push(owned, { ...owned, id: 'moved-custom', ownerDriveId: 'old-drive' }, attached);
    accounts.listBoundForUserOnPage.mockResolvedValue([attached]);
    facts.pageDrive.mockResolvedValueOnce(null);
    facts.pagePermission.mockResolvedValueOnce('none');
    facts.driveRole.mockResolvedValueOnce('MEMBER');
    expect(await authority.listAccounts({ actor, owner })).toBeNull();
    expect(await authority.listAccounts({ actor, owner })).toBeNull();
    expect(accounts.listForAgentPage).not.toHaveBeenCalled();
    expect(accounts.listBoundForUserOnPage).not.toHaveBeenCalled();
    const ordinary = await authority.listAccounts({ actor, owner });
    expect(ordinary?.map(({ id }) => id)).toEqual([owned.id, attached.id]);
    expect(accounts.listBoundForUserOnPage).toHaveBeenCalledWith({ agentPageId: owner.agentPageId, userId: actor.userId });
    const scoped = await authority.listAccounts({ actor, owner, allowedDriveIds: [imago.driveId] });
    expect(scoped?.map(({ id }) => id)).toEqual([owned.id]);
  });

  it('retains an existing unattended grant only under the original Imago delegation', async () => {
    const { authority, accounts, rows, execute } = setup();
    const scope: ApprovalScope = {
      origins: ['https://api.example.com:443' as CanonicalOrigin],
      operations: [{ class: 'unknown', name: 'generic_request' }],
      resources: [],
    };
    const delegated = account('delegated', {
      approvalPolicy: {
        scope, trigger: 'irreversible_only', duration: null, limits: { maxUsesPerHour: 10, maxBytesOut: 100_000, maxConcurrent: 2 }, approver: actor.userId,
      },
    });
    rows.push(delegated);
    const use = { actor, caller: { ...caller, sessionId: null }, accountId: delegated.id, request };
    const delegation = {
      kind: 'delegation', delegationId: 'original-delegation' as DelegationId, accountId: delegated.id as AccountId,
      agentPageId: caller.agentPageId, delegatedBy: caller.actingHumanUserId, scope, expired: false, revoked: false,
    } as const;
    accounts.boundAgentPageIds.mockResolvedValue([imago.pageId as AgentPageId]);
    expect(await authority.requestOperation(use)).toEqual({ ok: false, reason: 'account_unavailable' });
    expect(execute).not.toHaveBeenCalled();
    accounts.activeDelegation.mockImplementation(async ({ agentPageId }) => agentPageId === imago.pageId ? delegation : null);
    expect(await authority.requestOperation(use)).toEqual({ ok: false, reason: 'plane_unavailable' });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      grant: expect.objectContaining({ accountId: delegated.id, agentPageId: imago.pageId, delegationId: delegation.delegationId }),
    }));
  });

  it('does not disclose a missing account or let a different actor act for the Imago owner', async () => {
    const { authority, accounts, execute } = setup();
    const use = { actor, caller, accountId: personal.id, request };
    expect(await authority.requestOperation({ ...use, actor: credentialActor('visitor', null) })).toEqual({ ok: false, reason: 'refused' });
    expect(accounts.find).not.toHaveBeenCalled();
    expect(await authority.requestOperation({ ...use, accountId: 'missing' })).toEqual({ ok: false, reason: 'account_unavailable' });
    expect(accounts.openApprovals).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('asks again when another call consumes a personal account’s one-time approval before Imago', async () => {
    const { authority, accounts, execute } = setup();
    const use = { actor, caller, accountId: personal.id, request };
    const pending = await authority.requestOperation(use);
    if (pending.ok || pending.reason !== 'approval_required') throw new Error('Expected a one-time approval challenge');
    const approvalId = 'first-call' as ApprovalId;
    accounts.openApprovals.mockResolvedValue([{
      approvalId, accountId: personal.id, requestDigest: pending.digest, expiresAt: now + 60_000, consumed: false, steppedUp: true,
    }]);
    accounts.consumeApproval.mockResolvedValue(false);
    expect(pending.subject.account).toBe(personal.name);
    expect(await authority.requestOperation(use)).toEqual(pending);
    expect(accounts.consumeApproval).toHaveBeenCalledWith({ approvalId, grantId: expect.any(String), now });
    expect(execute).not.toHaveBeenCalled();
  });

  it('names the account on a command and a website sign-in waiting for approval', async () => {
    const { authority, rows } = setup();
    const key = account('server-key', { name: 'Build server', kind: 'ssh_key', allowedOrigins: ['ssh://build.example.com:22'] });
    const login = account('site-login', { name: 'Shop', kind: 'password', loginName: 'site-user' });
    rows.push(key, login);
    expect(await authority.requestSshCommand({ actor, caller, accountId: key.id, command: 'uptime', stdin: '' })).toMatchObject({
      reason: 'approval_required', subject: { account: 'Build server', command: 'uptime' },
    });
    expect(await authority.requestBrowserLogin({ actor, caller, accountId: login.id, origin: 'https://api.example.com', prepareSeal: async () => null })).toMatchObject({
      reason: 'approval_required', subject: { account: 'Shop', login: { username: 'site-user' } },
    });
  });

  it('shows the body of the exact request that is waiting, from its bytes', async () => {
    const { authority } = setup();
    const send = (body: string) => authority.requestOperation({ actor, caller, accountId: personal.id, request: { ...request, method: 'POST', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(body) } });
    expect(await send('{"to":"a@example.com"}')).toMatchObject({
      reason: 'approval_required', subject: { bodyBytes: 22, body: { kind: 'text', type: 'application/json', text: '{"to":"a@example.com"}', redacted: false } },
    });
    const bare = await authority.requestOperation({ actor, caller, accountId: personal.id, request });
    if (bare.ok || bare.reason !== 'approval_required') throw new Error('Expected an approval request');
    expect(bare.subject.body).toBeUndefined();
  });

  it('records no approval from a person who may not use the account', async () => {
    const { authority, accounts } = setup();
    const recordApproval = vi.fn().mockResolvedValue({ approvalId: 'approval', expiresAt: now + 60_000 });
    Object.assign(accounts, { recordApproval });
    const approval = { sessionId: 'session', accountId: personal.id, requestDigest: 'digest' };
    expect(await authority.approveRequest({ ...approval, actor: credentialActor('visitor', null) })).toEqual({ ok: false, reason: 'account_unavailable' });
    expect(recordApproval).not.toHaveBeenCalled();
    expect(await authority.approveRequest({ ...approval, actor })).toMatchObject({ ok: true });
    expect(recordApproval).toHaveBeenCalledTimes(1);
  });
});
