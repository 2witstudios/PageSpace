/**
 * Contract tests for GET /api/auth/google/callback
 *
 * These tests verify session-based authentication in OAuth callback flow.
 * Uses session-based auth with opaque tokens for web platform.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { GET } from '../callback/route';

vi.mock('google-auth-library', () => ({
  OAuth2Client: vi.fn().mockImplementation(() => ({
    getToken: vi.fn().mockResolvedValue({
      tokens: {
        id_token: 'valid-id-token',
        access_token: 'access-token',
      },
    }),
    verifyIdToken: vi.fn().mockResolvedValue({
      getPayload: () => ({
        sub: 'google-id-123',
        email: 'test@example.com',
        name: 'Test User',
        picture: 'https://example.com/avatar.png',
        email_verified: true,
        // The nonce the completed web flow requires: deriveOidcNonce(TEST_LOGIN_NONCE).
        // Hoisted mock factory can't reference the helper; a guard test keeps this
        // literal in step with it.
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
      userId: 'existing-user-456',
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

vi.mock('crypto', async () => {
  const actual = await vi.importActual('crypto');
  return {
    ...actual,
    default: {
      ...(actual as object),
      createHmac: vi.fn().mockReturnValue({
        update: vi.fn().mockReturnValue({
          digest: vi.fn().mockReturnValue('valid-signature'),
        }),
      }),
    },
  };
});

import { deriveOidcNonce } from '@/lib/auth/oauth-login-nonce';
import { authRepository } from '@/lib/repositories/auth-repository';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { appendSessionCookie } from '@/lib/auth/cookie-config';
import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';

// Test fixtures
const mockExistingUser = {
  id: 'existing-user-456',
  name: 'Existing User',
  email: 'test@example.com',
  googleId: 'google-id-123',
  tokenVersion: 1,
  role: 'user',
  provider: 'google',
};

// A web sign-in completes only in the browser it started in: the state's nonce
// must match the browser's per-provider nonce cookie. These callback tests
// exercise the completed web flow, so the request carries the matching Google
// nonce cookie (plain name: NODE_ENV is not 'production' under test) and the
// state carries the same nonce (added by default in createSignedState).
const TEST_LOGIN_NONCE = 'test-login-nonce-value';
const nonceCookieHeader = (nonce: string = TEST_LOGIN_NONCE) =>
  `oauth_login_nonce_google=${encodeURIComponent(JSON.stringify([{ n: nonce, t: Date.now() }]))}`;

const createCallbackRequest = (params: Record<string, string>) => {
  const url = new URL('http://localhost/api/auth/google/callback');
  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, value);
  });
  return new Request(url.toString(), {
    method: 'GET',
    headers: { Cookie: nonceCookieHeader() },
  });
};

const createSignedState = (data: Record<string, unknown>) => {
  // Default the browser-binding nonce so web-platform states match the cookie
  // above; an explicit `nonce` in `data` still wins.
  const withTimestamp = { timestamp: Date.now(), nonce: TEST_LOGIN_NONCE, ...data };
  const stateData = {
    data: withTimestamp,
    sig: 'valid-signature',
  };
  return Buffer.from(JSON.stringify(stateData)).toString('base64');
};

describe('GET /api/auth/google/callback', () => {
  const originalEnv = { ...process.env };

  it('the fake Google nonce matches the helper (guards the hard-coded literal above)', () => {
    expect(deriveOidcNonce(TEST_LOGIN_NONCE)).toBe('5nZ8bFg4XYtLmvKItpnNZZaBBR1FGkv1E2cvCr2974k');
  });

  beforeEach(() => {
    vi.clearAllMocks();

    // Set up env
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';
    process.env.GOOGLE_OAUTH_REDIRECT_URI = 'http://localhost/api/auth/google/callback';
    process.env.OAUTH_STATE_SECRET = 'test-state-secret';
    process.env.NEXTAUTH_URL = 'http://localhost';

    // Default mocks for successful flow
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({ allowed: true, attemptsRemaining: 5 });
    vi.mocked(provisionHomeDriveIfNeeded).mockResolvedValue({ driveId: 'existing-drive', created: false });

    // Default to existing user
    vi.mocked(authRepository.findUserByGoogleId).mockResolvedValue(mockExistingUser as never);
    vi.mocked(authRepository.findUserByEmail).mockResolvedValue(mockExistingUser as never);
    vi.mocked(authRepository.findUserById).mockResolvedValue(mockExistingUser as never);
    vi.mocked(authRepository.createUser).mockResolvedValue(mockExistingUser as never);
    vi.mocked(authRepository.updateUser).mockResolvedValue(undefined);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('session-based authentication', () => {
    it('given successful OAuth, should create session and redirect without CSRF token in URL', async () => {
      const state = createSignedState({
        platform: 'web',
        returnUrl: '/d',
      });

      const request = createCallbackRequest({
        code: 'valid-auth-code',
        state,
      });

      const response = await GET(request);

      // Verify session creation
      expect(sessionService.createSession).toHaveBeenCalledWith({
        authentication: { authenticatedAtMs: expect.any(Number), assurance: 'single_factor' },
        userId: mockExistingUser.id,
        type: 'user',
        scopes: ['*'],
        expiresInMs: 7 * 24 * 60 * 60 * 1000,
        createdByIp: '127.0.0.1',
      });

      // Verify session cookie is set
      expect(appendSessionCookie).toHaveBeenCalledTimes(1);
      expect(vi.mocked(appendSessionCookie).mock.calls[0][0]).toBeInstanceOf(Headers);
      expect(vi.mocked(appendSessionCookie).mock.calls[0][1]).toBe('ps_sess_mock_session_token');

      // Response should be a redirect
      expect(response.status).toBe(307);

      const location = response.headers.get('location')!;
      expect(location).toContain('auth=success');
      expect(location).not.toContain('csrfToken');
    });

    it('should revoke existing sessions on login (session fixation prevention)', async () => {
      const { revokeSessionsForLogin } = await import('@/lib/auth');

      const state = createSignedState({
        platform: 'web',
        returnUrl: '/d',
      });

      const request = createCallbackRequest({
        code: 'valid-auth-code',
        state,
      });

      await GET(request);

      expect(revokeSessionsForLogin).toHaveBeenCalledWith(
        mockExistingUser.id,
        undefined,
        'new_login',
        'Google OAuth'
      );
    });

    it('given provisioned drive, should redirect to that drive', async () => {
      vi.mocked(provisionHomeDriveIfNeeded).mockResolvedValue({
        driveId: 'new-drive-123',
        created: true,
      });

      const state = createSignedState({
        platform: 'web',
        returnUrl: '/d',
      });

      const request = createCallbackRequest({
        code: 'valid-auth-code',
        state,
      });

      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('location');
      expect(location).toContain('/d/new-drive-123');
    });

    it('given custom returnUrl, should redirect to that path', async () => {
      const state = createSignedState({
        platform: 'web',
        returnUrl: '/d/my-drive',
      });

      const request = createCallbackRequest({
        code: 'valid-auth-code',
        state,
      });

      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('location')!;
      expect(location).toContain('/d/my-drive');
    });
  });

  describe('error handling', () => {
    it('given OAuth error, should redirect to signin with error', async () => {
      const request = createCallbackRequest({
        error: 'access_denied',
      });

      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('location');
      expect(location).toContain('/auth/signin');
      expect(location).toContain('error=access_denied');
    });

    it('given rate limited IP, should redirect to signin with error', async () => {
      vi.mocked(checkDistributedRateLimit).mockResolvedValue({
        allowed: false,
        attemptsRemaining: 0,
        retryAfter: 900,
      });

      const state = createSignedState({
        platform: 'web',
        returnUrl: '/d',
      });

      const request = createCallbackRequest({
        code: 'valid-auth-code',
        state,
      });

      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('location');
      expect(location).toContain('/auth/signin');
      expect(location).toContain('error=rate_limit');
    });
  });
});
