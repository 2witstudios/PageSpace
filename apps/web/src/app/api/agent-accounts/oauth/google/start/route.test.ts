import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { readEnrollmentState } from '@/lib/agent-accounts/google-enrollment-flow';
import { POST } from './route';

const prepare = vi.hoisted(() => vi.fn());
vi.mock('next/server', async () => ({ NextResponse: (await import('next/dist/server/web/spec-extension/response')).NextResponse }));
vi.mock('@/lib/auth', () => ({ authenticateRequestWithOptions: vi.fn(), isAuthError: () => false }));
vi.mock('@/lib/agent-accounts/account-authority-client', () => ({ getAccountAuthority: () => ({ prepareOAuthEnrollment: prepare }) }));
vi.mock('@pagespace/lib/deployment-mode', () => ({ isOnPrem: () => false }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));

const secret = 'test-state-secret-0123456789abcdef';
const payload = { reconnectAccountId: 'legacy', returnTo: '/settings/agent-accounts' };
const post = (body: object) => POST(new Request('http://localhost/api/agent-accounts/oauth/google/start', { method: 'POST', body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'test-client');
  vi.stubEnv('OAUTH_STATE_SECRET', secret);
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: 'user_1', tokenType: 'session', tokenVersion: 0, sessionId: 'session', role: 'user', adminRoleVersion: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('Google recovery start', () => {
  it('requires the authority to approve the existing account before issuing a consent URL', async () => {
    prepare.mockResolvedValue({ ok: false, reason: 'forbidden' });
    expect((await post(payload)).status).toBe(403);
    expect(authenticateRequestWithOptions).toHaveBeenCalledWith(expect.any(Request), { allow: ['session'], requireCSRF: true });
    expect(prepare).toHaveBeenCalledWith({ actor: expect.objectContaining({ userId: 'user_1' }), reconnectAccountId: 'legacy' });
  });

  it('signs the account ID and uses the scopes returned by the authority', async () => {
    const requestedScopes = ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly'];
    prepare.mockResolvedValue({ ok: true, requestedScopes });
    const result = await post(payload);
    expect(result.status).toBe(200);
    const url = new URL((await result.json()).authorizeUrl);
    expect(url.searchParams.get('scope')).toBe(requestedScopes.join(' '));
    expect(readEnrollmentState({ secret, state: url.searchParams.get('state') ?? '', now: Date.now() })).toMatchObject({ ...payload, userId: 'user_1' });
    expect(result.headers.get('set-cookie')).toContain('HttpOnly');
  });

  it('rejects caller-supplied enrollment settings on a reconnect', async () => {
    expect((await post({ ...payload, owner: { kind: 'user' }, services: ['drive'] })).status).toBe(400);
    expect(prepare).not.toHaveBeenCalled();
  });
});
