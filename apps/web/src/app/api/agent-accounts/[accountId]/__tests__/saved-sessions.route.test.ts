/**
 * Slice 4c — /api/agent-accounts/[accountId]/session-policy and /sign-out. Thin adapters over the authority. Pinned
 * here: a settings change with no step-up reaches the authority as `stepUp: null` (it decides whether that widens); a
 * step-up token that does not verify is refused before the authority is called; a malformed policy never reaches it;
 * sign-out signs out the CALLER only (the actor is the authenticated person).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockAuthority = vi.hoisted(() => ({ updateSessionPolicy: vi.fn(), signOutSession: vi.fn() }));
const mockGetAuthority = vi.hoisted(() => vi.fn());
const mockConsumeStepUp = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => result !== null && typeof result === 'object' && 'error' in result),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, security: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: vi.fn(), auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/auth/step-up-service', () => ({ consumeStepUpGrant: mockConsumeStepUp }));
vi.mock('@pagespace/lib/permissions/permissions', () => ({ canUserViewPage: vi.fn().mockResolvedValue(true) }));
vi.mock('@pagespace/db/db', () => ({ db: { select: vi.fn(() => ({ from: () => ({ where: async () => [] }) })) } }));
vi.mock('@/lib/agent-accounts/account-authority-client', () => ({ getAccountAuthority: mockGetAuthority }));

import { POST as SESSION_POLICY } from '../session-policy/route';
import { POST as SIGN_OUT } from '../sign-out/route';
import { authenticateRequestWithOptions } from '@/lib/auth';

const STEP_UP_TOKEN = 'ps_stepup_canary_0123456789abcdef';
const settings = {
  account: { id: 'acct_1', kind: 'password', name: 'Shop', ownerKind: 'user', providerSlug: null, allowedOrigins: ['https://shop.example:443'], acknowledgment: 'dedicated_agent_account', status: 'active', upstreamRevocation: null, lastUsedAt: null, createdAt: 1, revokedAt: null, ready: true, publicKey: null, loginName: 'agent', signedInUntil: null },
  autoApprove: null,
  usesThisHour: null,
  sessionPolicy: { maxAgeDays: 3, reuseWithoutAsking: true, allowScheduled: false },
  bindings: [],
  delegations: [],
  canBind: true,
};
const context = { params: Promise.resolve({ accountId: 'acct_1' }) };
const request = (method: string, url: string, payload?: unknown) => new Request(`http://localhost${url}`, { method, body: payload === undefined ? undefined : JSON.stringify(payload), headers: { 'content-type': 'application/json' } });
const policy = { maxAgeDays: 3, reuseWithoutAsking: true, allowScheduled: false };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: 'user_1', tokenVersion: 0, tokenType: 'session' as const, sessionId: 'sess_1', role: 'user' as const, adminRoleVersion: 0 });
  mockGetAuthority.mockReturnValue(mockAuthority);
});

describe('POST /api/agent-accounts/[accountId]/session-policy', () => {
  it('given no step-up, should pass stepUp: null and answer the authority’s 401 when it widens', async () => {
    mockAuthority.updateSessionPolicy.mockResolvedValue({ ok: false, reason: 'step_up_required' });
    const response = await SESSION_POLICY(request('POST', '/api/agent-accounts/acct_1/session-policy', policy), context);
    expect({ status: response.status, call: mockAuthority.updateSessionPolicy.mock.calls[0]?.[0] }).toEqual({ status: 401, call: { actor: expect.objectContaining({ userId: 'user_1' }), accountId: 'acct_1', policy, stepUp: null } });
  });

  it('given a verified step-up, should pass a proof naming a digest of the token (never the token) and answer the settings', async () => {
    mockConsumeStepUp.mockResolvedValue({ ok: true });
    mockAuthority.updateSessionPolicy.mockResolvedValue({ ok: true, settings });
    const response = await SESSION_POLICY(request('POST', '/api/agent-accounts/acct_1/session-policy', { ...policy, stepUpToken: STEP_UP_TOKEN }), context);
    const call = mockAuthority.updateSessionPolicy.mock.calls[0]?.[0] as { stepUp: { challengeId: string } };
    const body = (await response.json()) as { settings: { sessionPolicy: unknown } };
    expect({ status: response.status, proof: call.stepUp.challengeId.startsWith('stepup:'), leaks: JSON.stringify(call).includes(STEP_UP_TOKEN), policy: body.settings.sessionPolicy }).toEqual({ status: 200, proof: true, leaks: false, policy });
  });

  it('given a step-up that does not verify, or a malformed policy, should refuse before the authority', async () => {
    mockConsumeStepUp.mockResolvedValue({ ok: false });
    const badToken = await SESSION_POLICY(request('POST', '/api/agent-accounts/acct_1/session-policy', { ...policy, stepUpToken: STEP_UP_TOKEN }), context);
    const tooLong = await SESSION_POLICY(request('POST', '/api/agent-accounts/acct_1/session-policy', { ...policy, maxAgeDays: 365 }), context);
    const extra = await SESSION_POLICY(request('POST', '/api/agent-accounts/acct_1/session-policy', { ...policy, sessionUserId: 'user_2' }), context);
    expect({ statuses: [badToken.status, tooLong.status, extra.status], called: mockAuthority.updateSessionPolicy.mock.calls.length }).toEqual({ statuses: [401, 400, 400], called: 0 });
  });
});

describe('POST /api/agent-accounts/[accountId]/sign-out', () => {
  it('given the caller, should sign out the caller’s own saved sign-in and say how many', async () => {
    mockAuthority.signOutSession.mockResolvedValue({ ok: true, signedOut: 1 });
    const response = await SIGN_OUT(request('POST', '/api/agent-accounts/acct_1/sign-out'), context);
    expect({ status: response.status, body: await response.json(), call: mockAuthority.signOutSession.mock.calls[0]?.[0] }).toEqual({ status: 200, body: { signedOut: 1 }, call: { actor: expect.objectContaining({ userId: 'user_1' }), loginAccountId: 'acct_1' } });
  });

  it('given a login the caller cannot see, should answer 404', async () => {
    mockAuthority.signOutSession.mockResolvedValue({ ok: false, reason: 'account_unavailable' });
    const response = await SIGN_OUT(request('POST', '/api/agent-accounts/acct_1/sign-out'), context);
    expect(response.status).toBe(404);
  });
});
