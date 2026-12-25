/**
 * Security tests for open redirect protection in Google OAuth flow.
 *
 * These tests verify that returnUrl is validated to prevent attackers from
 * redirecting OAuth callbacks to external domains.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { POST } from '../signin/route';
import { GET } from '../callback/route';

// Mock dependencies for signin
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
  checkDistributedRateLimit: vi.fn().mockResolvedValue({ allowed: true, attemptsRemaining: 5 }),
  resetDistributedRateLimit: vi.fn(),
  DISTRIBUTED_RATE_LIMITS: {
    LOGIN: { maxAttempts: 5, windowMs: 900000, blockDurationMs: 900000, progressiveDelay: true },
    REFRESH: { maxAttempts: 10, windowMs: 60000 },
  },
}));

vi.mock('@/lib/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth');
  return {
    getClientIP: vi.fn().mockReturnValue('127.0.0.1'),
    revokeSessionsForLogin: vi.fn().mockResolvedValue(0),
    createWebDeviceToken: vi.fn().mockResolvedValue('ps_dev_mock_token'),
    isSafeReturnUrl: actual.isSafeReturnUrl,
  };
});

vi.mock('google-auth-library', () => ({
  OAuth2Client: vi.fn().mockImplementation(() => ({
    getToken: vi.fn().mockResolvedValue({
      tokens: { id_token: 'valid-id-token', access_token: 'access-token' },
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
    findUserByGoogleId: vi.fn().mockResolvedValue({
      id: 'user-123',
      name: 'Test User',
      email: 'test@example.com',
      googleId: 'google-id-123',
      tokenVersion: 1,
      role: 'user',
      provider: 'google',
    }),
    findUserByEmail: vi.fn().mockResolvedValue({
      id: 'user-123',
      name: 'Test User',
      email: 'test@example.com',
      googleId: 'google-id-123',
      tokenVersion: 1,
      role: 'user',
      provider: 'google',
    }),
    findUserById: vi.fn().mockResolvedValue({
      id: 'user-123',
      name: 'Test User',
      email: 'test@example.com',
      googleId: 'google-id-123',
      tokenVersion: 1,
      role: 'user',
      provider: 'google',
    }),
    createUser: vi.fn(),
    updateUser: vi.fn().mockResolvedValue(undefined),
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
vi.mock('@pagespace/lib/auth/pkce', () => ({
  generatePKCE: vi.fn().mockResolvedValue(null),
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

vi.mock('@pagespace/lib/monitoring/activity-tracker', () => ({
  trackAuthEvent: vi.fn(),
}));

vi.mock('@paralleldrive/cuid2', () => ({
  createId: vi.fn().mockReturnValue('mock-id'),
  init: vi.fn(() => vi.fn(() => 'test-cuid')),
}));

vi.mock('@pagespace/lib/onboarding/home-drive', () => ({
  provisionHomeDriveIfNeeded: vi.fn().mockResolvedValue({ driveId: 'existing-drive', created: false }),
}));

vi.mock('@/lib/auth/google-avatar', () => ({
  resolveGoogleAvatarImage: vi.fn().mockResolvedValue(null),
}));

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

const createSigninRequest = (body: Record<string, unknown>) => {
  return new Request('http://localhost/api/auth/google/signin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
};

// A web sign-in completes only in the browser it started in: the state's nonce
// must match the browser's per-provider nonce cookie. The callback tests here
// exercise the completed web flow, so the request carries the matching Google
// nonce cookie and the state carries the same nonce (defaulted below).
const TEST_LOGIN_NONCE = 'test-login-nonce-value';
const nonceCookieHeader = (nonce: string = TEST_LOGIN_NONCE) =>
  `oauth_login_nonce_google=${encodeURIComponent(JSON.stringify([{ n: nonce, t: Date.now() }]))}`;

const createCallbackRequest = (params: Record<string, string>) => {
  const url = new URL('http://localhost/api/auth/google/callback');
  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, value);
  });
  return new Request(url.toString(), { method: 'GET', headers: { Cookie: nonceCookieHeader() } });
};

const createSignedState = (data: Record<string, unknown>) => {
  const withTimestamp = { timestamp: Date.now(), nonce: TEST_LOGIN_NONCE, ...data };
  const stateData = { data: withTimestamp, sig: 'valid-signature' };
  return Buffer.from(JSON.stringify(stateData)).toString('base64');
};

import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import { deriveOidcNonce } from '@/lib/auth/oauth-login-nonce';

describe('Open Redirect Protection', () => {
  it('the fake Google nonce matches the helper (guards the hard-coded literal above)', () => {
    expect(deriveOidcNonce(TEST_LOGIN_NONCE)).toBe('5nZ8bFg4XYtLmvKItpnNZZaBBR1FGkv1E2cvCr2974k');
  });

  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';
    process.env.GOOGLE_OAUTH_REDIRECT_URI = 'http://localhost/api/auth/google/callback';
    process.env.OAUTH_STATE_SECRET = 'test-state-secret';
    process.env.NEXTAUTH_URL = 'http://localhost';

    // Reset rate limiting mock
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({ allowed: true, attemptsRemaining: 5 });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('POST /api/auth/google/signin - returnUrl validation', () => {
    it('given valid relative returnUrl, should accept and include in OAuth URL', async () => {
      const request = createSigninRequest({
        returnUrl: '/d/my-drive',
        platform: 'web',
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.url).toMatch(/^https:\/\/accounts\.google\.com\//);
    });

    it('given absolute external URL, should reject with 400', async () => {
      const request = createSigninRequest({
        returnUrl: 'https://evil.com/steal',
        platform: 'web',
        deviceId: 'device-123',
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe('Invalid return URL. Must be a relative path.');
    });

    it('given protocol-relative URL (//evil.com), should reject with 400', async () => {
      const request = createSigninRequest({
        returnUrl: '//evil.com/steal',
        platform: 'web',
        deviceId: 'device-123',
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe('Invalid return URL. Must be a relative path.');
    });

    it('given backslash URL (/\\evil.com), should reject with 400', async () => {
      const request = createSigninRequest({
        returnUrl: '/\\evil.com/steal',
        platform: 'web',
        deviceId: 'device-123',
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe('Invalid return URL. Must be a relative path.');
    });

    it('given javascript: in the path, should reject with 400', async () => {
      // A colon in a QUERY VALUE is data and now passes validation (the OAuth
      // consent redirect_uri fix) — the scheme-smuggling shape that must stay
      // rejected is a colon in the PATH portion.
      const request = createSigninRequest({
        returnUrl: '/javascript:alert(1)',
        platform: 'web',
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe('Invalid return URL. Must be a relative path.');
    });

    it('given URL-encoded malicious URL, should reject with 400', async () => {
      // %2f%2f = //
      const request = createSigninRequest({
        returnUrl: '/%2f%2fevil.com',
        platform: 'web',
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data.error).toBe('Invalid return URL. Must be a relative path.');
    });

    it('given no returnUrl, should accept (defaults to /d)', async () => {
      const request = createSigninRequest({
        platform: 'web',
      });

      const response = await POST(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.url).toMatch(/^https:\/\/accounts\.google\.com\//);
    });
  });

  describe('GET /api/auth/google/callback - defense-in-depth validation', () => {
    it('given unsafe returnUrl in state, should redirect to /d instead', async () => {
      // Simulate a state that somehow has an unsafe returnUrl (legacy or bypass)
      const state = createSignedState({
        platform: 'web',
        deviceId: 'device-123',
        returnUrl: 'https://evil.com/steal',
      });

      const request = createCallbackRequest({
        code: 'valid-auth-code',
        state,
      });

      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('location')!;
      expect(location).not.toContain('evil.com');
      expect(location).toContain('/d?auth=success');
      expect(location).not.toContain('csrfToken');
    });

    it('given safe returnUrl in state, should redirect to that path without CSRF token in URL', async () => {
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
      expect(location).toContain('/d/my-drive?auth=success');
      expect(location).not.toContain('csrfToken');
    });

    it('given protocol-relative URL in legacy state, should redirect to /d', async () => {
      const state = createSignedState({
        platform: 'web',
        returnUrl: '//evil.com/steal',
      });

      const request = createCallbackRequest({
        code: 'valid-auth-code',
        state,
      });

      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('location');
      expect(location).not.toContain('evil.com');
      expect(location).toContain('/d');
    });
  });
});
