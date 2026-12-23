import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { profileFrom } from '../avatar-menu/avatar-menu';

// The real /api/auth/me handler answers here, so the profile is read from the body the server
// sends and not from one a test made up. Only its session, user and agent reads are stand-ins.
const db = vi.hoisted(() => ({ user: {} as Record<string, unknown> }));
vi.mock('@/lib/auth', () => ({ authenticateRequestWithOptions: async () => ({ userId: 'u' }), isAuthError: () => false }));
vi.mock('@/lib/repositories/auth-repository', () => ({ authRepository: { findUserById: async () => db.user } }));
vi.mock('@pagespace/lib/services/agent-identities', () => ({ getAgentIdentitySummary: async () => ({ ownerUserId: null, claimedAt: null, source: null }) }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: () => {} }));

const { GET } = await import('@/app/api/auth/me/route');

const asked = async (user: Record<string, unknown>, server: { readonly key: string; readonly mode?: string }) => {
  vi.stubEnv('RESEND_API_KEY', server.key);
  vi.stubEnv('DEPLOYMENT_MODE', server.mode ?? 'cloud');
  db.user = { id: 'u', name: 'Ada', email: 'ada@example.com', image: null, role: 'user', subscriptionTier: 'free', accountType: 'human', ...user };
  const response = await GET(new Request('http://localhost/api/auth/me'));
  return profileFrom(JSON.parse(await response.text())).mustVerifyEmail;
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('who is asked to verify their email, from the real /api/auth/me', () => {
  test('only a person who is unverified, where the email can be sent', async () => {
    const mail = { key: 're_test' };
    assert({
      given: 'an unverified and a verified person, an agent, then an unverified person on a server with no mail key and on a self-hosted one',
      should: 'ask only the first',
      actual: [
        await asked({ emailVerified: null }, mail),
        await asked({ emailVerified: new Date('2026-01-02T03:04:05Z') }, mail),
        await asked({ emailVerified: null, accountType: 'agent' }, mail),
        await asked({ emailVerified: null }, { key: '' }),
        await asked({ emailVerified: null }, { key: 're_test', mode: 'onprem' }),
      ],
      expected: [true, false, false, false, false],
    });
  });
});
