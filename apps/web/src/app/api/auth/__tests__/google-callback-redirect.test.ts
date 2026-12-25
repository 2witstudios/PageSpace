/**
 * Tests for Google OAuth callback redirect to Getting Started drive
 */

import { describe, expect, test, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import { GET } from '../google/callback/route';

function createSignedState(data: Record<string, unknown>): string {
  const withTimestamp = { timestamp: Date.now(), ...data };
  const payload = JSON.stringify(withTimestamp);
  const sig = crypto.createHmac('sha256', 'test-oauth-state-secret').update(payload).digest('hex');
  return Buffer.from(JSON.stringify({ data: withTimestamp, sig })).toString('base64');
}

// A web sign-in sets a session only when it finishes in the browser it started
// in: the signed state's nonce must match the browser's per-provider nonce
// cookie. These tests exercise that completed web flow, so they carry a nonce in
// the state and the matching Google nonce cookie on the request.
const TEST_LOGIN_NONCE = 'test-login-nonce-value';
const defaultState = createSignedState({ returnUrl: '/d', platform: 'web', nonce: TEST_LOGIN_NONCE });

// Cookie header for the Google login-nonce ring (plain name: NODE_ENV is not
// 'production' under test, so no `__Host-` prefix).
function nonceCookieHeader(nonce: string = TEST_LOGIN_NONCE): string {
  const ring = encodeURIComponent(JSON.stringify([{ n: nonce, t: Date.now() }]));
  return `oauth_login_nonce_google=${ring}`;
}

vi.mock('google-auth-library', () => ({
  OAuth2Client: vi.fn().mockImplementation(() => ({
    getToken: vi.fn().mockResolvedValue({
      tokens: {
        id_token: 'mock-id-token',
      },
    }),
    verifyIdToken: vi.fn().mockResolvedValue({
      getPayload: () => ({
        sub: 'google-id',
        email: 'test@example.com',
        name: 'Test User',
        picture: 'https://example.com/avatar.png',
        email_verified: true,
        // The nonce the completed web flow requires: deriveOidcNonce(TEST_LOGIN_NONCE).
        // Hoisted mock factory can't reference the helper; a guard test below keeps
        // this literal in step with it.
        nonce: '5nZ8bFg4XYtLmvKItpnNZZaBBR1FGkv1E2cvCr2974k',
      }),
    }),
  })),
}));

vi.mock('@/lib/repositories/auth-repository', () => ({
  authRepository: {
    findUserByGoogleId: vi.fn(),
    findUserByEmail: vi.fn(),
    findUserById: vi.fn(),
    createUser: vi.fn(),
    updateUser: vi.fn(),
  },
}));

// Mock session service from @pagespace/lib/auth
vi.mock('@pagespace/lib/auth/session-service', () => ({
  sessionService: {
    createSession: vi.fn().mockResolvedValue('ps_sess_mock_session_token'),
    validateSession: vi.fn().mockResolvedValue({
      sessionId: 'mock-session-id',
      userId: 'user-123',
      userRole: 'user',
      tokenVersion: 0,
      type: 'user',
      scopes: ['*'],
    }),
    revokeAllUserSessions: vi.fn().mockResolvedValue(0),
    revokeSession: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('@pagespace/lib/auth/csrf-utils', () => ({
  generateCSRFToken: vi.fn().mockReturnValue('mock-csrf-token'),
}));
vi.mock('@pagespace/lib/auth/exchange-codes', () => ({
  createExchangeCode: vi.fn().mockResolvedValue('mock-exchange-code'),
}));
vi.mock('@pagespace/lib/auth/pkce', () => ({
  consumePKCEVerifier: vi.fn().mockResolvedValue(null),
}));
vi.mock('@pagespace/lib/auth/constants', () => ({
  SESSION_DURATION_MS: 7 * 24 * 60 * 60 * 1000,
}));

// Mock cookie utilities
vi.mock('@/lib/auth/cookie-config', () => ({
  appendSessionCookie: vi.fn(),
  appendClearCookies: vi.fn(),
  getSessionFromCookies: vi.fn().mockReturnValue('ps_sess_mock_session_token'),
  createDeviceTokenHandoffCookie: vi.fn().mockReturnValue('ps_device_token=mock; Path=/; Max-Age=60'),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => {
  const childLogger = {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(() => childLogger),
  };
  return {
    logger: childLogger,
    loggers: {
      auth: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
      security: { warn: vi.fn() },
    },
  };
});
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: vi.fn(),
}));
vi.mock('@pagespace/lib/auth/device-auth-utils', () => ({
  validateOrCreateDeviceToken: vi.fn().mockResolvedValue({
      deviceToken: 'mock-device-token',
      deviceTokenRecordId: 'device-record-id',
      deviceId: 'device-1',
    }),
}));

vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn(),
  resetDistributedRateLimit: vi.fn(),
  DISTRIBUTED_RATE_LIMITS: {
    LOGIN: {
      maxAttempts: 5,
      windowMs: 900000,
      blockDurationMs: 900000,
      progressiveDelay: true,
    },
  },
}));

vi.mock('@pagespace/lib/monitoring/activity-tracker', () => ({
  trackAuthEvent: vi.fn(),
}));

vi.mock('@paralleldrive/cuid2', () => ({
  createId: vi.fn(() => 'mock-id'),
  init: vi.fn(() => vi.fn(() => 'test-cuid')),
}));

vi.mock('@pagespace/lib/onboarding/home-drive', () => ({
  provisionHomeDriveIfNeeded: vi.fn(),
}));

vi.mock('@/lib/auth/google-avatar', () => ({
  resolveGoogleAvatarImage: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth');
  return {
    getClientIP: vi.fn(() => '127.0.0.1'),
    revokeSessionsForLogin: vi.fn().mockResolvedValue(0),
    createWebDeviceToken: vi.fn().mockResolvedValue('ps_dev_mock_token'),
    isSafeReturnUrl: actual.isSafeReturnUrl,
  };
});

import { authRepository } from '@/lib/repositories/auth-repository';
import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { deriveOidcNonce } from '@/lib/auth/oauth-login-nonce';

describe('/api/auth/google/callback redirect', () => {
  test('the fake Google nonce matches the helper (guards the hard-coded literal above)', () => {
    expect(deriveOidcNonce(TEST_LOGIN_NONCE)).toBe('5nZ8bFg4XYtLmvKItpnNZZaBBR1FGkv1E2cvCr2974k');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OAUTH_STATE_SECRET = 'test-oauth-state-secret';

    vi.mocked(checkDistributedRateLimit).mockResolvedValue({ allowed: true, attemptsRemaining: 5 });
    vi.mocked(provisionHomeDriveIfNeeded).mockResolvedValue({
      driveId: 'drive-123',
      created: true,
    });

    vi.mocked(authRepository.findUserByGoogleId).mockResolvedValue(null);
    vi.mocked(authRepository.findUserByEmail).mockResolvedValue(null);
    vi.mocked(authRepository.findUserById).mockResolvedValue(null);
    vi.mocked(authRepository.createUser).mockResolvedValue({
      id: 'user-123',
      name: 'Test User',
      email: 'test@example.com',
      googleId: 'google-id',
      tokenVersion: 0,
      role: 'user',
    } as never);
    vi.mocked(authRepository.updateUser).mockResolvedValue(undefined);
  });

  test('given new user, should redirect to Getting Started drive', async () => {
    const request = new Request(
      `http://localhost/api/auth/google/callback?code=valid-code&state=${encodeURIComponent(defaultState)}`,
      { method: 'GET', headers: { Cookie: nonceCookieHeader() } }
    );

    const response = await GET(request);

    expect(provisionHomeDriveIfNeeded).toHaveBeenCalledWith('user-123');
    expect(provisionHomeDriveIfNeeded).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(307);
    expect(response.headers.get('Location')).toContain('/d/drive-123');
    expect(response.headers.get('Location')).toContain('auth=success');
  });

  test('given existing user with drives, should redirect to default dashboard', async () => {
    vi.mocked(provisionHomeDriveIfNeeded).mockResolvedValue({
      driveId: 'existing-drive',
      created: false,
    });
    vi.mocked(authRepository.findUserByGoogleId).mockResolvedValue({
      id: 'user-123',
      name: 'Existing User',
      email: 'test@example.com',
      googleId: 'google-id',
      tokenVersion: 0,
      role: 'user',
    } as never);
    vi.mocked(authRepository.findUserByEmail).mockResolvedValue({
      id: 'user-123',
      name: 'Existing User',
      email: 'test@example.com',
      googleId: 'google-id',
      tokenVersion: 0,
      role: 'user',
    } as never);

    const request = new Request(
      `http://localhost/api/auth/google/callback?code=valid-code&state=${encodeURIComponent(defaultState)}`,
      { method: 'GET', headers: { Cookie: nonceCookieHeader() } }
    );

    const response = await GET(request);

    expect(response.headers.get('Location')).toContain('/d');
    expect(response.headers.get('Location')).not.toContain('/d/drive-');
  });

  test('given provisioning throws error, should still redirect successfully', async () => {
    vi.mocked(provisionHomeDriveIfNeeded).mockRejectedValueOnce(new Error('DB error'));

    const request = new Request(
      `http://localhost/api/auth/google/callback?code=valid-code&state=${encodeURIComponent(defaultState)}`,
      { method: 'GET', headers: { Cookie: nonceCookieHeader() } }
    );

    const response = await GET(request);

    expect(response.status).toBe(307);
    expect(response.headers.get('Location')).toContain('/d');
  });
});
