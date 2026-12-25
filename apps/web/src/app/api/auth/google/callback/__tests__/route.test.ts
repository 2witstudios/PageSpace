/**
 * Contract tests for GET /api/auth/google/callback
 *
 * Tests the Google OAuth callback endpoint that handles the redirect from Google.
 * Verifies the Request -> Response contract and boundary obligations.
 *
 * Coverage:
 * - OAuth error handling (access_denied, generic errors)
 * - Validation of callback parameters (code, state)
 * - State parameter parsing (valid signed, unsigned, malformed, missing)
 * - Unsafe returnUrl fallback
 * - Rate limiting
 * - Google token exchange and verification
 * - Missing email / missing payload from Google
 * - User creation / update logic
 * - Drive provisioning
 * - Session management (fixation prevention, validation failure)
 * - CSRF token generation
 * - Rate limit reset (success and failure)
 * - Desktop / iOS / Web platform redirects
 * - Error handling
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';

const mockGetToken = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    tokens: {
      id_token: 'mock-id-token',
    },
  })
);

const mockVerifyIdToken = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    getPayload: () => ({
      sub: 'google-id-123',
      email: 'test@example.com',
      name: 'Test User',
      picture: 'https://example.com/avatar.png',
      email_verified: true,
    }),
  })
);

vi.mock('google-auth-library', () => ({
  OAuth2Client: vi.fn().mockImplementation(() => ({
    getToken: mockGetToken,
    verifyIdToken: mockVerifyIdToken,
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

vi.mock('@pagespace/lib/auth/device-auth-utils', () => ({
  validateOrCreateDeviceToken: vi.fn().mockResolvedValue({
      deviceToken: 'mock-device-token',
      deviceTokenRecordId: 'device-record-id',
      deviceId: 'device-1',
    }),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
      auth: {
        error: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
      },
      security: {
        warn: vi.fn(),
      },
    },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: vi.fn(),
}));

vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn(),
  resetDistributedRateLimit: vi.fn().mockResolvedValue(undefined),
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
  createId: vi.fn(() => 'mock-cuid'),
  init: vi.fn(() => vi.fn(() => 'test-cuid')),
}));

vi.mock('@pagespace/lib/onboarding/home-drive', () => ({
  provisionHomeDriveIfNeeded: vi.fn().mockResolvedValue({ driveId: 'drive-123', created: false }),
}));

vi.mock('@/lib/auth', () => ({
  getClientIP: vi.fn(() => '127.0.0.1'),
  isSafeReturnUrl: vi.fn(() => true),
  revokeSessionsForLogin: vi.fn().mockResolvedValue(0),
  createWebDeviceToken: vi.fn().mockResolvedValue('ps_dev_mock_token'),
}));

vi.mock('@/lib/auth/cookie-config', () => ({
  appendSessionCookie: vi.fn(),
  createDeviceTokenHandoffCookie: vi.fn().mockReturnValue('ps_device_token=mock; Path=/; Max-Age=60'),
}));

vi.mock('@/lib/auth/invite-acceptance-adapters', () => ({
  buildAcceptancePorts: vi.fn(() => ({})),
}));

vi.mock('@/lib/auth/native-invite-acceptance', () => ({
  consumeAnyInviteIfPresent: vi.fn().mockResolvedValue({
    kind: null,
    invitedDriveId: null,
    invitedPageId: null,
    connectionId: null, invitedOrgId: null, orgLandingPath: null,
  }),
  consumeAllInvitesForEmail: vi.fn().mockResolvedValue({
    drivesAccepted: 0,
    pagesAccepted: 0,
    connectionsCreated: 0,
  }),
}));

vi.mock('@/lib/auth/google-avatar', () => ({
  resolveGoogleAvatarImage: vi.fn().mockResolvedValue(null),
}));

import { GET } from '../route';
import { authRepository } from '@/lib/repositories/auth-repository';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { createExchangeCode } from '@pagespace/lib/auth/exchange-codes';
import { validateOrCreateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { checkDistributedRateLimit, resetDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import { trackAuthEvent } from '@pagespace/lib/monitoring/activity-tracker';
import { createId } from '@paralleldrive/cuid2';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { getClientIP, isSafeReturnUrl } from '@/lib/auth';
import { appendSessionCookie } from '@/lib/auth/cookie-config';
import { resolveGoogleAvatarImage } from '@/lib/auth/google-avatar';
import { deriveOidcNonce } from '@/lib/auth/oauth-login-nonce';
import {
  consumeAnyInviteIfPresent,
  consumeAllInvitesForEmail,
} from '@/lib/auth/native-invite-acceptance';

// Default browser-binding nonce shared by the signed state and the request's
// nonce cookie, so the web-session branch's nonce check passes by default. A
// test can override the state's nonce or omit the cookie to exercise a mismatch.
const TEST_LOGIN_NONCE = 'test-login-nonce-value';

// Helper to create signed state. Carries the default login nonce unless the
// caller supplies its own `nonce` (or `nonce: undefined` to omit it).
function createSignedState(
  data: Record<string, unknown>,
  secret: string = 'test-oauth-state-secret'
): string {
  const withNonce = 'nonce' in data ? data : { nonce: TEST_LOGIN_NONCE, ...data };
  const withTimestamp = { timestamp: Date.now(), ...withNonce };
  const payload = JSON.stringify(withTimestamp);
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return Buffer.from(JSON.stringify({ data: withTimestamp, sig })).toString('base64');
}

// Cookie header carrying the login-nonce ring the web-session branch checks.
// NODE_ENV is not 'production' under test, so the cookie uses its plain name.
function nonceCookieHeader(nonce: string = TEST_LOGIN_NONCE): string {
  const ring = JSON.stringify([{ n: nonce, t: Date.now() }]);
  return `oauth_login_nonce_google=${encodeURIComponent(ring)}`;
}

const mockNewUser = {
  id: 'user-123',
  name: 'Test User',
  email: 'test@example.com',
  googleId: 'google-id-123',
  tokenVersion: 0,
  role: 'user',
  provider: 'google',
  image: null,
  emailVerified: new Date(),
};

const mockExistingUser = {
  id: 'existing-user-456',
  name: 'Existing User',
  email: 'test@example.com',
  googleId: 'google-id-123',
  tokenVersion: 1,
  role: 'user',
  provider: 'google',
  image: null,
  emailVerified: new Date(),
};

const defaultSignedState = createSignedState({ returnUrl: '/d', platform: 'web' });

const createCallbackRequest = (
  params: Record<string, string> = {}
) => {
  const url = new URL('http://localhost/api/auth/google/callback');
  // Include signed state by default for valid callbacks
  if (!('state' in params) && ('code' in params)) {
    url.searchParams.set('state', defaultSignedState);
  }
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return new Request(url.toString(), {
    method: 'GET',
    headers: {
      'User-Agent': 'TestBrowser/1.0',
      Cookie: nonceCookieHeader(),
    },
  });
};

describe('GET /api/auth/google/callback', () => {
  const originalEnv = {
    GOOGLE_OAUTH_CLIENT_ID: process.env.GOOGLE_OAUTH_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    GOOGLE_OAUTH_REDIRECT_URI: process.env.GOOGLE_OAUTH_REDIRECT_URI,
    NEXTAUTH_URL: process.env.NEXTAUTH_URL,
    WEB_APP_URL: process.env.WEB_APP_URL,
    OAUTH_STATE_SECRET: process.env.OAUTH_STATE_SECRET,
  };

  beforeEach(() => {
    vi.resetAllMocks();

    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';
    process.env.GOOGLE_OAUTH_REDIRECT_URI = 'http://localhost/api/auth/google/callback';
    process.env.NEXTAUTH_URL = 'https://example.com';
    process.env.WEB_APP_URL = 'https://example.com';
    process.env.OAUTH_STATE_SECRET = 'test-oauth-state-secret';

    // Reset Google mocks to default successful behavior
    mockGetToken.mockResolvedValue({
      tokens: { id_token: 'mock-id-token' },
    });
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-id-123',
        email: 'test@example.com',
        name: 'Test User',
        picture: 'https://example.com/avatar.png',
        email_verified: true,
        // The token nonce Google echoed: the hash of the state's login nonce, so
        // the return-binding check passes by default on web/android.
        nonce: deriveOidcNonce(TEST_LOGIN_NONCE),
      }),
    });

    // Default mocks for successful flow
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({ allowed: true, attemptsRemaining: 5 });
    vi.mocked(resetDistributedRateLimit).mockResolvedValue(undefined);

    // Default session mocks
    vi.mocked(sessionService.createSession).mockResolvedValue('ps_sess_mock_session_token');
    vi.mocked(sessionService.validateSession).mockResolvedValue({
      sessionId: 'mock-session-id',
      userId: 'user-123',
      userRole: 'user',
      tokenVersion: 0,
      type: 'user',
      scopes: ['*'],
    } as never);
    vi.mocked(sessionService.revokeAllUserSessions).mockResolvedValue(0);
    vi.mocked(generateCSRFToken).mockReturnValue('mock-csrf-token');
    vi.mocked(createExchangeCode).mockResolvedValue('mock-exchange-code');

    // Default device token mock
    vi.mocked(validateOrCreateDeviceToken).mockResolvedValue({
      deviceToken: 'mock-device-token',
      deviceTokenRecordId: 'device-record-id',
      deviceId: 'device-1',
    } as never);

    // Default cuid mock
    vi.mocked(createId).mockReturnValue('mock-cuid');

    // Default provisioning mock
    vi.mocked(provisionHomeDriveIfNeeded).mockResolvedValue({ driveId: 'drive-123', created: false });

    // Default getClientIP mock
    vi.mocked(getClientIP).mockReturnValue('127.0.0.1');
    vi.mocked(isSafeReturnUrl).mockReturnValue(true);

    // vi.resetAllMocks() above wipes the vi.mock factory implementations of
    // the dispatcher; re-prime them so the route's await-and-destructure
    // doesn't trip into the catch block.
    vi.mocked(consumeAnyInviteIfPresent).mockResolvedValue({
      kind: null,
      invitedDriveId: null,
      invitedPageId: null,
      connectionId: null, invitedOrgId: null, orgLandingPath: null,
    });
    vi.mocked(consumeAllInvitesForEmail).mockResolvedValue({
      drivesAccepted: 0,
      pagesAccepted: 0,
      connectionsCreated: 0,
    });

    // Default avatar resolution
    vi.mocked(resolveGoogleAvatarImage).mockResolvedValue(null);

    // Default to new user flow
    vi.mocked(authRepository.findUserByGoogleId).mockResolvedValue(null);
    vi.mocked(authRepository.findUserByEmail).mockResolvedValue(null);
    vi.mocked(authRepository.findUserById).mockResolvedValue(null);
    vi.mocked(authRepository.createUser).mockResolvedValue(mockNewUser as never);
    vi.mocked(authRepository.updateUser).mockResolvedValue(undefined);

  });

  afterEach(() => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = originalEnv.GOOGLE_OAUTH_CLIENT_ID;
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = originalEnv.GOOGLE_OAUTH_CLIENT_SECRET;
    process.env.GOOGLE_OAUTH_REDIRECT_URI = originalEnv.GOOGLE_OAUTH_REDIRECT_URI;
    process.env.NEXTAUTH_URL = originalEnv.NEXTAUTH_URL;
    process.env.WEB_APP_URL = originalEnv.WEB_APP_URL;
    process.env.OAUTH_STATE_SECRET = originalEnv.OAUTH_STATE_SECRET;
    // A stubbed NODE_ENV (e.g. 'production' in the baseUrl-safety test) must not
    // leak into later tests: it flips the login-nonce cookie name to the
    // __Host- form, so the plain-named test cookie would no longer be found.
    vi.unstubAllEnvs();
  });

  describe('sign-in completes in the system browser', () => {
    const PAGESPACE_UA =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) PageSpace/1.0.32 Chrome/130.0.0.0 Electron/33.4.11 Safari/537.36';

    it('serves the system-browser page to the desktop shell', async () => {
      const url = new URL('http://localhost/api/auth/google/callback');
      url.searchParams.set('code', 'oauth-code');
      url.searchParams.set('state', defaultSignedState);
      const request = new Request(url.toString(), {
        method: 'GET',
        headers: { 'User-Agent': PAGESPACE_UA },
      });

      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(response.headers.get('location')).toBeNull();
      // The OAuth round-trip is left for the system browser to finish.
      expect(mockGetToken).not.toHaveBeenCalled();
      const body = await response.text();
      expect(body.toLowerCase()).toContain('open pagespace in your browser');
    });
  });

  describe('OAuth error handling', () => {
    it('redirects with access_denied when Google returns access_denied error', async () => {
      const request = createCallbackRequest({ error: 'access_denied' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=access_denied');
    });

    it('redirects with oauth_error for other Google errors', async () => {
      const request = createCallbackRequest({ error: 'some_other_error' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });

    it('truncates long error strings in logs', async () => {
      const longError = 'a'.repeat(200);
      const request = createCallbackRequest({ error: longError });
      await GET(request);

      expect(loggers.auth.warn).toHaveBeenCalledWith(
        'OAuth callback rejected',
        expect.objectContaining({ errorHint: longError.slice(0, 100) })
      );
    });

    it('uses request origin when no env URLs set', async () => {
      delete process.env.NEXTAUTH_URL;
      delete process.env.WEB_APP_URL;

      const request = createCallbackRequest({ error: 'some_error' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin');
    });
  });

  describe('validation of callback parameters', () => {
    it('rejects when code is missing', async () => {
      const request = createCallbackRequest({});
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });

    it('rejects when code is empty string', async () => {
      const state = createSignedState({ returnUrl: '/d', platform: 'web' });
      const request = createCallbackRequest({ code: '', state });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });
  });

  describe('state parameter parsing', () => {
    it('parses valid signed state with returnUrl', async () => {
      const state = createSignedState({ returnUrl: '/account', platform: 'web' });
      const request = createCallbackRequest({ code: 'valid-code', state });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/account');
    });

    it('rejects state with invalid signature', async () => {
      const badState = Buffer.from(JSON.stringify({
        data: { returnUrl: '/evil', platform: 'web' },
        sig: 'invalid-signature',
      })).toString('base64');

      const request = createCallbackRequest({ code: 'valid-code', state: badState });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });

    it('rejects unsigned state', async () => {
      const unsignedState = Buffer.from(JSON.stringify({
        returnUrl: '/custom-url',
      })).toString('base64');

      const request = createCallbackRequest({ code: 'valid-code', state: unsignedState });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });

    it('rejects malformed state', async () => {
      const request = createCallbackRequest({ code: 'valid-code', state: 'not-json' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });

    it('rejects when state is not provided', async () => {
      // Explicitly pass empty state to prevent default signed state
      const url = new URL('http://localhost/api/auth/google/callback');
      url.searchParams.set('code', 'valid-code');
      const request = new Request(url.toString(), { method: 'GET', headers: { 'User-Agent': 'TestBrowser/1.0' } });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });

    it('extracts deviceId and deviceName from valid state', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'dev-abc',
        deviceName: 'My Mac',
      });

      const request = createCallbackRequest({ code: 'valid-code', state });
      await GET(request);

      expect(validateOrCreateDeviceToken).toHaveBeenCalledWith(
        expect.objectContaining({
          authentication: { authenticatedAtMs: expect.any(Number), assurance: 'single_factor' },
          deviceId: 'dev-abc',
          deviceName: 'My Mac',
        })
      );
    });

    it('SEC-2 (partial) a Google callback records single-factor evidence on the session it creates (D-OW-45)', async () => {
      const before = Date.now();
      await GET(createCallbackRequest({ code: 'valid-code', state: createSignedState({ platform: 'web' }) }));

      const [options] = vi.mocked(sessionService.createSession).mock.calls[0];
      expect(options.authentication).toEqual({ authenticatedAtMs: expect.any(Number), assurance: 'single_factor' });
      expect(options.authentication?.authenticatedAtMs).toBeGreaterThanOrEqual(before);
    });

    it('uses data.returnUrl default when missing from signed state', async () => {
      const state = createSignedState({ platform: 'web' });

      const request = createCallbackRequest({ code: 'valid-code', state });
      const response = await GET(request);

      const location = response.headers.get('Location')!;
      expect(location).toContain('/d');
    });
  });

  describe('unsafe returnUrl fallback', () => {
    it('falls back to /d when returnUrl is unsafe', async () => {
      vi.mocked(isSafeReturnUrl).mockReturnValue(false);

      const state = createSignedState({ returnUrl: 'https://evil.com', platform: 'web' });
      const request = createCallbackRequest({ code: 'valid-code', state });
      const response = await GET(request);

      const location = response.headers.get('Location')!;
      expect(location).toContain('/d');
      expect(location).not.toContain('evil.com');
    });
  });

  describe('rate limiting', () => {
    it('redirects to signin with rate_limit error when rate limited', async () => {
      vi.mocked(checkDistributedRateLimit).mockResolvedValue({
        allowed: false,
        attemptsRemaining: 0,
        retryAfter: 900,
      });

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=rate_limit');
    });
  });

  describe('token exchange and verification', () => {
    it('redirects with oauth_error when no id_token received', async () => {
      mockGetToken.mockResolvedValueOnce({ tokens: {} });

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });

    it('redirects with oauth_error when payload is null', async () => {
      mockVerifyIdToken.mockResolvedValueOnce({
        getPayload: () => null,
      });

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });

    it('redirects with oauth_error when email is missing from payload', async () => {
      mockVerifyIdToken.mockResolvedValueOnce({
        getPayload: () => ({
          sub: 'google-id-123',
          name: 'Test User',
          nonce: deriveOidcNonce(TEST_LOGIN_NONCE),
        }),
      });

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });
  });

  describe('user creation', () => {
    it('creates a new user when none exists', async () => {
      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(authRepository.createUser).toHaveBeenCalledTimes(1);
    });

    it('uses email prefix as name when Google name is not provided', async () => {
      mockVerifyIdToken.mockResolvedValueOnce({
        getPayload: () => ({
          sub: 'google-id-123',
          email: 'john@example.com',
          name: null,
          picture: null,
          email_verified: true,
          nonce: deriveOidcNonce(TEST_LOGIN_NONCE),
        }),
      });

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(authRepository.createUser).toHaveBeenCalledTimes(1);
    });

    it('updates new user avatar when resolvedImage differs from null', async () => {
      vi.mocked(resolveGoogleAvatarImage).mockResolvedValue('/processed-avatar.jpg');

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      expect(authRepository.updateUser).toHaveBeenCalledWith(mockNewUser.id, expect.objectContaining({ image: '/processed-avatar.jpg' }));
    });

    it('does not update new user avatar when resolvedImage matches initial null', async () => {
      vi.mocked(resolveGoogleAvatarImage).mockResolvedValue(null);

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      // updateUser should NOT be called since resolvedImage is null and user.image is null
      expect(authRepository.updateUser).not.toHaveBeenCalled();
    });
  });

  describe('user update scenarios', () => {
    it('updates existing user without googleId', async () => {
      const userWithoutGoogleId = { ...mockExistingUser, googleId: null };
      vi.mocked(authRepository.findUserByGoogleId).mockResolvedValueOnce(userWithoutGoogleId as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(userWithoutGoogleId as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce(mockExistingUser as never);

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(authRepository.updateUser).toHaveBeenCalledWith(userWithoutGoogleId.id, expect.objectContaining({ googleId: 'google-id-123' }));
    });

    it('updates existing user without name', async () => {
      const userWithoutName = { ...mockExistingUser, name: null };
      vi.mocked(authRepository.findUserByGoogleId).mockResolvedValueOnce(userWithoutName as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(userWithoutName as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce({ ...userWithoutName, name: 'Test User' } as never);

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(authRepository.updateUser).toHaveBeenCalledWith(userWithoutName.id, expect.objectContaining({ name: 'Test User' }));
    });

    it('updates existing user with different avatar', async () => {
      const userWithOldAvatar = { ...mockExistingUser, image: '/old-avatar.jpg' };
      vi.mocked(resolveGoogleAvatarImage).mockResolvedValue('/new-avatar.jpg');
      vi.mocked(authRepository.findUserByGoogleId).mockResolvedValueOnce(userWithOldAvatar as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(userWithOldAvatar as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce({ ...userWithOldAvatar, image: '/new-avatar.jpg' } as never);

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      const updateArgs = vi.mocked(authRepository.updateUser).mock.calls[0];
      expect(updateArgs[0]).toBe(userWithOldAvatar.id);
      expect(updateArgs[1]).toEqual({
        googleId: 'google-id-123',
        provider: 'google',
        name: 'Existing User',
        image: '/new-avatar.jpg',
        emailVerified: expect.any(Date),
      });
    });

    it('updates existing user with unverified email when email_verified', async () => {
      const userUnverified = { ...mockExistingUser, emailVerified: null };
      vi.mocked(authRepository.findUserByGoogleId).mockResolvedValueOnce(userUnverified as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(userUnverified as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce({ ...userUnverified, emailVerified: new Date() } as never);

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      const updateCall = vi.mocked(authRepository.updateUser).mock.calls[0];
      expect(updateCall[0]).toBe(userUnverified.id);
      expect(updateCall[1]).toHaveProperty('emailVerified');
      expect(updateCall[1].emailVerified).toBeInstanceOf(Date);
    });

    it('does not update complete existing user', async () => {
      const fullyUpdatedUser = {
        ...mockExistingUser,
        googleId: 'google-id-123',
        name: 'Existing User',
        image: null,
        emailVerified: new Date(),
      };
      vi.mocked(authRepository.findUserByGoogleId).mockResolvedValue(fullyUpdatedUser as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValue(fullyUpdatedUser as never);

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(authRepository.updateUser).not.toHaveBeenCalled();
    });

    it('handles re-fetch returning null after update (falls back to original user)', async () => {
      const existingUser = { ...mockExistingUser, googleId: null };
      vi.mocked(authRepository.findUserByGoogleId).mockResolvedValueOnce(existingUser as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(existingUser as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce(null);

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
    });
  });

  describe('drive provisioning', () => {
    it('redirects to provisioned drive when newly created', async () => {
      vi.mocked(provisionHomeDriveIfNeeded).mockResolvedValue({
        driveId: 'provisioned-drive-id',
        created: true,
      });

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      const location = response.headers.get('Location')!;
      expect(location).toContain('/d/provisioned-drive-id');
    });

    it('uses original returnUrl when drive already exists', async () => {
      vi.mocked(provisionHomeDriveIfNeeded).mockResolvedValue({
        driveId: 'existing-drive',
        created: false,
      });

      const state = createSignedState({ returnUrl: '/account', platform: 'web' });
      const request = createCallbackRequest({ code: 'valid-code', state });
      const response = await GET(request);

      const location = response.headers.get('Location')!;
      expect(location).toContain('/account');
    });

    it('continues on drive provisioning error', async () => {
      vi.mocked(provisionHomeDriveIfNeeded).mockRejectedValueOnce(new Error('DB error'));

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      expect(loggers.auth.error).toHaveBeenCalledWith(
        'Failed to provision Home drive',
        new Error('DB error'),
        { userId: mockNewUser.id, provider: 'google' }
      );
    });
  });

  describe('session management', () => {
    it('revokes existing sessions before creating new one', async () => {
      const { revokeSessionsForLogin } = await import('@/lib/auth');

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(revokeSessionsForLogin).toHaveBeenCalledWith(
        mockNewUser.id,
        undefined,
        'new_login',
        'Google OAuth'
      );
    });

    it('redirects with oauth_error when session validation fails', async () => {
      vi.mocked(sessionService.validateSession).mockResolvedValue(null as never);

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
    });

    it('generates CSRF token bound to session', async () => {
      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(sessionService.validateSession).toHaveBeenCalledWith('ps_sess_mock_session_token');
      expect(generateCSRFToken).toHaveBeenCalledWith('mock-session-id');
    });
  });

  describe('rate limit reset', () => {
    it('resets rate limit on successful callback', async () => {
      vi.mocked(getClientIP).mockReturnValue('10.0.0.1');

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(resetDistributedRateLimit).toHaveBeenCalledWith('oauth:callback:ip:10.0.0.1');
    });

    it('logs warning when rate limit reset fails', async () => {
      vi.mocked(resetDistributedRateLimit).mockRejectedValueOnce(new Error('Redis error'));

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      expect(loggers.auth.warn).toHaveBeenCalledWith(
        'Rate limit reset failed after successful OAuth callback',
        expect.objectContaining({ error: 'Redis error' })
      );
    });

    it('handles non-Error rate limit reset failure', async () => {
      vi.mocked(resetDistributedRateLimit).mockRejectedValueOnce('string-error');

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(loggers.auth.warn).toHaveBeenCalledWith(
        'Rate limit reset failed after successful OAuth callback',
        expect.objectContaining({ error: 'string-error' })
      );
    });
  });

  describe('web platform redirect', () => {
    it('redirects to returnUrl with auth success without CSRF token in URL', async () => {
      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/d');
      expect(location).toContain('auth=success');
      expect(location).not.toContain('csrfToken');
    });

    it('sets session cookie for web redirect', async () => {
      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(appendSessionCookie).toHaveBeenCalledTimes(1);
      const [webHeaders, webToken] = vi.mocked(appendSessionCookie).mock.calls[0];
      expect(webHeaders).toBeInstanceOf(Headers);
      expect(webToken).toBe('ps_sess_mock_session_token');
    });
  });

  describe('web sign-in completes in the browser it started in', () => {
    // A callback request with NO nonce cookie (the browser that finishes the
    // flow is not the one that started it, or the cookie expired).
    const requestWithoutNonceCookie = (state: string) => {
      const url = new URL('http://localhost/api/auth/google/callback');
      url.searchParams.set('code', 'valid-code');
      url.searchParams.set('state', state);
      return new Request(url.toString(), {
        method: 'GET',
        headers: { 'User-Agent': 'TestBrowser/1.0' },
      });
    };

    it('does not set a web session and redirects to login_retry when no nonce cookie is present', async () => {
      const response = await GET(
        requestWithoutNonceCookie(createSignedState({ returnUrl: '/d', platform: 'web' })),
      );

      expect(appendSessionCookie).not.toHaveBeenCalled();
      expect(response.status).toBe(307);
      expect(response.headers.get('Location')).toContain('/auth/signin?error=login_retry');
    });

    it('does not set a web session when the state nonce does not match the cookie', async () => {
      // Cookie carries TEST_LOGIN_NONCE (via createCallbackRequest); state a different one.
      const request = createCallbackRequest({
        code: 'valid-code',
        state: createSignedState({ returnUrl: '/d', platform: 'web', nonce: 'a-different-nonce' }),
      });
      const response = await GET(request);

      expect(appendSessionCookie).not.toHaveBeenCalled();
      expect(response.headers.get('Location')).toContain('/auth/signin?error=login_retry');
    });

    it('does not require a nonce for the desktop branch (it sets no web session)', async () => {
      const response = await GET(
        requestWithoutNonceCookie(
          createSignedState({ returnUrl: '/d', platform: 'desktop', deviceId: 'd1', deviceName: 'Mac' }),
        ),
      );

      // Desktop mints a handoff bridge + exchange code; it never sets a web session.
      expect(appendSessionCookie).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain('pagespace://auth-exchange');
    });

    it('refuses the iOS branch before any account work — it is not completed here', async () => {
      const { revokeSessionsForLogin } = await import('@/lib/auth');
      const response = await GET(
        requestWithoutNonceCookie(
          createSignedState({ returnUrl: '/d', platform: 'ios', deviceId: 'i1', deviceName: 'iPhone' }),
        ),
      );

      // iOS signs in natively; this web callback refuses it and bounces back to
      // the app with an error, setting no web session and handing off nothing.
      const location = response.headers.get('Location')!;
      expect(location).toContain('pagespace://auth-error?error=oauth_error');
      expect(location).not.toContain('auth-exchange');

      // Refused before any account work: the code is never even exchanged, and
      // no user, session, invite or cookie work runs.
      expect(mockGetToken).not.toHaveBeenCalled();
      expect(authRepository.createUser).not.toHaveBeenCalled();
      expect(authRepository.updateUser).not.toHaveBeenCalled();
      expect(revokeSessionsForLogin).not.toHaveBeenCalled();
      expect(consumeAnyInviteIfPresent).not.toHaveBeenCalled();
      expect(consumeAllInvitesForEmail).not.toHaveBeenCalled();
      expect(sessionService.createSession).not.toHaveBeenCalled();
      expect(appendSessionCookie).not.toHaveBeenCalled();

      // It records the refusal, and never a success.
      expect(auditRequest).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({
          eventType: 'auth.login.failure',
          details: expect.objectContaining({ reason: 'google_oauth_rejected' }),
        }),
      );
      expect(auditRequest).not.toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({ eventType: 'auth.login.success' }),
      );
    });

    // The check runs first; only then does the account work run. For a sign-in
    // that didn't start in this browser, none of that work happens.
    const expectNoSigninWork = async (platform: string) => {
      const { revokeSessionsForLogin } = await import('@/lib/auth');
      const response = await GET(
        requestWithoutNonceCookie(createSignedState({ returnUrl: '/d', platform })),
      );

      expect(response.headers.get('Location')).toContain('/auth/signin?error=login_retry');
      expect(authRepository.createUser).not.toHaveBeenCalled();
      expect(authRepository.updateUser).not.toHaveBeenCalled();
      expect(revokeSessionsForLogin).not.toHaveBeenCalled();
      expect(consumeAnyInviteIfPresent).not.toHaveBeenCalled();
      expect(consumeAllInvitesForEmail).not.toHaveBeenCalled();
      expect(sessionService.createSession).not.toHaveBeenCalled();
      expect(appendSessionCookie).not.toHaveBeenCalled();
      // It records the refusal like the other rejections, and never a success.
      expect(auditRequest).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({
          eventType: 'auth.login.failure',
          details: expect.objectContaining({ reason: 'login_retry', provider: 'google' }),
        }),
      );
      expect(auditRequest).not.toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({ eventType: 'auth.login.success' }),
      );
    };

    it('checks first, before the account work, for a web sign-in', () => expectNoSigninWork('web'));

    it('checks first, before the account work, for an android sign-in', () => expectNoSigninWork('android'));

    it('carries the return path and invite onto the retry page', async () => {
      const response = await GET(
        requestWithoutNonceCookie(
          createSignedState({ returnUrl: '/s/tok-1', platform: 'web', inviteToken: 'ps_invite_abc123def456' }),
        ),
      );
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=login_retry');
      expect(location).toContain('next=%2Fs%2Ftok-1');
      expect(location).toContain('invite=ps_invite_abc123def456');
    });
  });

  describe('desktop platform redirect', () => {
    it('returns handoff bridge HTML containing deep link with exchange code', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'desktop-dev-123',
        deviceName: 'My Mac',
      });

      const request = createCallbackRequest({ code: 'valid-code', state });
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toContain('text/html');
      const body = await response.text();
      expect(body).toContain('pagespace://auth-exchange');
      expect(body).toContain('code=mock-exchange-code');
      expect(body).toContain('provider=google');
      expect(body).toContain('http-equiv="refresh"');
    });

    it('echoes the exchange state on the deep link when the signed state carries one', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'desktop-dev-123',
        exchangeState: 'desktop-exchange-state-1',
      });

      const response = await GET(createCallbackRequest({ code: 'valid-code', state }));
      const body = await response.text();

      expect(body).toContain('pagespace://auth-exchange');
      expect(body).toContain('state=desktop-exchange-state-1');
    });

    it('omits the deep-link state when the signed state carries no exchange state', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'desktop-dev-123',
      });

      const response = await GET(createCallbackRequest({ code: 'valid-code', state }));
      const body = await response.text();

      expect(body).toContain('pagespace://auth-exchange');
      expect(body).not.toContain('state=');
    });

    it('emits hardened security headers on the handoff bridge response', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'desktop-dev-123',
        deviceName: 'My Mac',
      });

      const request = createCallbackRequest({ code: 'valid-code', state });
      const response = await GET(request);

      const csp = response.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("style-src 'unsafe-inline'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).toContain("form-action 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain('img-src');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('X-Frame-Options')).toBe('DENY');
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    });

    it('includes isNewUser flag in deep link for newly provisioned drives', async () => {
      vi.mocked(provisionHomeDriveIfNeeded).mockResolvedValue({
        driveId: 'new-drive',
        created: true,
      });

      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'desktop-dev-123',
      });

      const request = createCallbackRequest({ code: 'valid-code', state });
      const response = await GET(request);
      const body = await response.text();

      expect(body).toContain('isNewUser=true');
    });

    it('returns a desktop sign-in with no deviceId to the app', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
      });

      const request = createCallbackRequest({ code: 'valid-code', state });
      const response = await GET(request);

      // Desktop failures go back to the app, not a browser page.
      expect(response.status).toBe(303);
      const location = response.headers.get('Location')!;
      expect(location).toBe('pagespace://auth-error?error=oauth_error');
    });

    it('uses user-agent as fallback device name for desktop', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'dev-123',
      });

      const request = createCallbackRequest({ code: 'valid-code', state });
      await GET(request);

      expect(validateOrCreateDeviceToken).toHaveBeenCalledWith(
        expect.objectContaining({
          authentication: { authenticatedAtMs: expect.any(Number), assurance: 'single_factor' },
          deviceName: 'TestBrowser/1.0',
        })
      );
    });

    it('resets rate limit for desktop platform', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'dev-123',
      });

      vi.mocked(resetDistributedRateLimit).mockResolvedValue(undefined);

      const request = createCallbackRequest({ code: 'valid-code', state });
      await GET(request);

      // resetDistributedRateLimit is called in both the main flow and the desktop flow
      expect(resetDistributedRateLimit).toHaveBeenCalledWith('oauth:callback:ip:127.0.0.1');
    });

    it('logs warning when desktop rate limit reset fails', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'dev-123',
      });

      // The first reset call (main flow) succeeds, desktop-specific .catch handler
      vi.mocked(resetDistributedRateLimit)
        .mockResolvedValueOnce(undefined) // main flow reset
        .mockRejectedValueOnce(new Error('Redis down')); // desktop flow reset

      const request = createCallbackRequest({ code: 'valid-code', state });
      await GET(request);

      // The desktop flow catches and logs the error
      expect(loggers.auth.warn).toHaveBeenCalledWith(
        'Rate limit reset failed',
        expect.objectContaining({ error: 'Redis down' })
      );
    });

    it('records the desktop login once, through the shared login entry', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'dev-123',
      });

      const request = createCallbackRequest({ code: 'valid-code', state });
      await GET(request);

      // One login entry per sign-in: the shared call every platform makes,
      // which notes the platform. The desktop branch no longer records a second.
      expect(trackAuthEvent).toHaveBeenCalledTimes(1);
      expect(trackAuthEvent).toHaveBeenCalledWith(
        mockNewUser.id,
        'login',
        expect.objectContaining({
          provider: 'google',
          platform: 'desktop',
        })
      );
    });

    it('creates exchange code with correct parameters', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'dev-123',
      });

      const request = createCallbackRequest({ code: 'valid-code', state });
      await GET(request);

      expect(createExchangeCode).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionToken: 'ps_sess_mock_session_token',
          csrfToken: 'mock-csrf-token',
          deviceToken: 'mock-device-token',
          provider: 'google',
          userId: mockNewUser.id,
        })
      );
    });
  });

  describe('iOS platform is refused', () => {
    const iosState = () =>
      createSignedState({ returnUrl: '/d', platform: 'ios', deviceId: 'ios-dev' });

    it('bounces back to the app with an error and completes no sign-in', async () => {
      const response = await GET(createCallbackRequest({ code: 'valid-code', state: iosState() }));

      const location = response.headers.get('Location')!;
      expect(location).toContain('pagespace://auth-error?error=oauth_error');
      expect(location).not.toContain('auth-exchange');
      expect(createExchangeCode).not.toHaveBeenCalled();
      expect(validateOrCreateDeviceToken).not.toHaveBeenCalled();
      expect(sessionService.createSession).not.toHaveBeenCalled();
      expect(authRepository.createUser).not.toHaveBeenCalled();
      expect(appendSessionCookie).not.toHaveBeenCalled();
    });

    it('records the refusal and never a success', async () => {
      await GET(createCallbackRequest({ code: 'valid-code', state: iosState() }));

      expect(auditRequest).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({
          eventType: 'auth.login.failure',
          details: expect.objectContaining({ reason: 'google_oauth_rejected' }),
        }),
      );
      expect(trackAuthEvent).not.toHaveBeenCalled();
    });
  });

  // The returned token must echo the nonce this sign-in sent (web/android). The
  // PKCE verifier is null throughout these tests, so these also cover the case
  // where nothing else bound the exchange: a non-matching return is still refused.
  describe('return binding', () => {
    const webState = () => createSignedState({ returnUrl: '/d', platform: 'web' });
    const payloadWithNonce = (nonce: string) => ({
      getPayload: () => ({
        sub: 'google-id-123',
        email: 'test@example.com',
        name: 'Test User',
        email_verified: true,
        nonce,
      }),
    });

    it('completes a web return whose token nonce matches', async () => {
      const response = await GET(createCallbackRequest({ code: 'valid-code', state: webState() }));

      expect(sessionService.createSession).toHaveBeenCalled();
      expect(response.headers.get('Location')).toContain('auth=success');
    });

    it('starts again and does no account work when the token nonce does not match', async () => {
      mockVerifyIdToken.mockResolvedValueOnce(payloadWithNonce(deriveOidcNonce('a-different-login-nonce')));

      const response = await GET(createCallbackRequest({ code: 'valid-code', state: webState() }));

      expect(response.headers.get('Location')).toContain('/auth/signin?error=login_retry');
      expect(sessionService.createSession).not.toHaveBeenCalled();
      expect(authRepository.createUser).not.toHaveBeenCalled();
      expect(appendSessionCookie).not.toHaveBeenCalled();
    });

    it('starts again when the token carries no nonce (a sign-in begun before this shipped)', async () => {
      mockVerifyIdToken.mockResolvedValueOnce({
        getPayload: () => ({
          sub: 'google-id-123',
          email: 'test@example.com',
          name: 'Test User',
          email_verified: true,
        }),
      });

      const response = await GET(createCallbackRequest({ code: 'valid-code', state: webState() }));

      expect(response.headers.get('Location')).toContain('/auth/signin?error=login_retry');
      expect(sessionService.createSession).not.toHaveBeenCalled();
    });

    it('refuses a non-matching return even though no PKCE verifier bound the exchange', async () => {
      // consumePKCEVerifier resolves null by default here, so getToken ran with
      // no verifier; the nonce alone refuses the mismatched return.
      mockVerifyIdToken.mockResolvedValueOnce(payloadWithNonce(deriveOidcNonce('a-different-login-nonce')));

      const response = await GET(createCallbackRequest({ code: 'valid-code', state: webState() }));

      expect(response.headers.get('Location')).toContain('/auth/signin?error=login_retry');
      expect(sessionService.createSession).not.toHaveBeenCalled();
    });

    it('leaves desktop unchanged — it completes without a token-nonce check', async () => {
      // Desktop carries no login nonce, so a non-matching token nonce does not gate it.
      mockVerifyIdToken.mockResolvedValueOnce(payloadWithNonce(deriveOidcNonce('irrelevant')));

      const response = await GET(
        createCallbackRequest({
          code: 'valid-code',
          state: createSignedState({ returnUrl: '/d', platform: 'desktop', deviceId: 'd1', deviceName: 'Mac' }),
        }),
      );

      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain('pagespace://auth-exchange');
    });
  });

  describe('auth event logging', () => {
    it('logs login event on successful callback', async () => {
      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      expect(auditRequest).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({
          eventType: 'auth.login.success',
          userId: mockNewUser.id,
          sessionId: 'mock-session-id',
          details: { method: 'Google OAuth' },
        })
      );
      expect(trackAuthEvent).toHaveBeenCalledWith(
        mockNewUser.id,
        'login',
        expect.objectContaining({
          provider: 'google',
        })
      );
    });
  });

  describe('error handling', () => {
    it('redirects with oauth_error on unexpected exception', async () => {
      mockGetToken.mockRejectedValueOnce(new Error('Network failure'));

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('/auth/signin?error=oauth_error');
      expect(loggers.auth.error).toHaveBeenCalledWith(
        'Google OAuth callback error',
        new Error('Network failure')
      );
    });

    it('error handler uses origin not full request URL as redirect base', async () => {
      mockGetToken.mockRejectedValueOnce(new Error('fail'));

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      const location = response.headers.get('Location')!;
      const locationUrl = new URL(location);
      // Should redirect to origin + path, not include original query params from req.url
      expect(locationUrl.origin).toBe('https://example.com');
      expect(locationUrl.pathname).toBe('/auth/signin');
      expect(locationUrl.searchParams.get('error')).toBe('oauth_error');
      // Must NOT contain callback params from the original request
      expect(locationUrl.searchParams.has('code')).toBe(false);
    });

    it('error handler fallback uses origin not raw req.url when env vars unset', async () => {
      delete process.env.NEXTAUTH_URL;
      delete process.env.WEB_APP_URL;
      mockGetToken.mockRejectedValueOnce(new Error('fail'));

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      const location = response.headers.get('Location')!;
      const locationUrl = new URL(location);
      // Redirect should use origin only, not include query params from the original callback URL
      expect(locationUrl.pathname).toBe('/auth/signin');
      expect(locationUrl.searchParams.get('error')).toBe('oauth_error');
      expect(locationUrl.searchParams.has('code')).toBe(false);
      expect(locationUrl.searchParams.has('state')).toBe(false);
    });
  });

  describe('PII scrub in log metadata', () => {
    const findInfoCall = (msg: string) =>
      vi.mocked(loggers.auth.info).mock.calls.find(call => call[0] === msg);

    it('masks email in "Creating new user" log', async () => {
      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      const call = findInfoCall('Creating new user via Google OAuth');
      expect(call).toBeDefined();
      const meta = call?.[1] as { email?: string };
      expect(meta.email).toBe('te***@example.com');
    });

    it('does not include name in "New user created" log', async () => {
      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      const call = findInfoCall('New user created via Google OAuth');
      expect(call).toBeDefined();
      const meta = call?.[1] as Record<string, unknown>;
      expect(meta).not.toHaveProperty('name');
      expect(meta).toHaveProperty('userId');
    });

    it('masks email in "Updating existing user" log', async () => {
      const userWithoutGoogleId = { ...mockExistingUser, googleId: null };
      vi.mocked(authRepository.findUserByGoogleId).mockResolvedValueOnce(userWithoutGoogleId as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(userWithoutGoogleId as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce(mockExistingUser as never);

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      const call = findInfoCall('Updating existing user via Google OAuth');
      expect(call).toBeDefined();
      const meta = call?.[1] as { email?: string };
      expect(meta.email).toBe('te***@example.com');
    });

    it('does not include name in "User updated" log', async () => {
      const userWithoutGoogleId = { ...mockExistingUser, googleId: null };
      vi.mocked(authRepository.findUserByGoogleId).mockResolvedValueOnce(userWithoutGoogleId as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(userWithoutGoogleId as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce(mockExistingUser as never);

      const request = createCallbackRequest({ code: 'valid-code' });
      await GET(request);

      const call = findInfoCall('User updated via Google OAuth');
      expect(call).toBeDefined();
      const meta = call?.[1] as Record<string, unknown>;
      expect(meta).not.toHaveProperty('name');
      expect(meta).toHaveProperty('userId');
    });

    it('masks email in desktop missing-deviceId error log', async () => {
      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
      });

      const request = createCallbackRequest({ code: 'valid-code', state });
      await GET(request);

      const errCall = vi.mocked(loggers.auth.error).mock.calls.find(
        call => call[0] === 'Desktop OAuth callback missing deviceId'
      );
      expect(errCall).toBeDefined();
      const meta = errCall?.[1] as { email?: string };
      expect(meta.email).toBe('te***@example.com');
    });
  });

  describe('production baseUrl safety', () => {
    it('returns 500 when NEXTAUTH_URL and WEB_APP_URL are both unset in production', async () => {
      delete process.env.NEXTAUTH_URL;
      delete process.env.WEB_APP_URL;
      vi.stubEnv('NODE_ENV', 'production');

      const request = createCallbackRequest({ code: 'valid-code' });
      const response = await GET(request);

      expect(response.status).toBe(500);
    });
  });

  describe('invite acceptance via OAuth', () => {
    // Per-test factory: a single module-level signed state would embed a fixed
    // timestamp and could expire mid-suite, causing flaky failures.
    const stateWithInvite = () =>
      createSignedState({
        returnUrl: '/d',
        platform: 'web',
        inviteToken: 'ps_invite_abc123def456',
      });

    beforeEach(() => {
      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValue({
        kind: null,
        invitedDriveId: null,
        invitedPageId: null,
        connectionId: null, invitedOrgId: null, orgLandingPath: null,
      });
      vi.mocked(consumeAllInvitesForEmail).mockResolvedValue({
        drivesAccepted: 0,
        pagesAccepted: 0,
        connectionsCreated: 0,
      });
    });

    it('calls consumeAnyInviteIfPresent for new users when inviteToken is in state and redirects to /dashboard/<driveId>?invited=1', async () => {
      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: 'drive',
        invitedDriveId: 'drive-789',
        invitedPageId: null,
        connectionId: null, invitedOrgId: null, orgLandingPath: null,
      });

      const request = createCallbackRequest({ code: 'valid-code', state: stateWithInvite() });
      const response = await GET(request);

      expect(consumeAnyInviteIfPresent).toHaveBeenCalledWith(
        expect.objectContaining({
          inviteToken: 'ps_invite_abc123def456',
          isNewUser: true,
          email: 'test@example.com',
        }),
      );

      const location = response.headers.get('Location')!;
      expect(location).toContain('/d/drive-789');
      expect(location).toContain('invited=1');
    });

    it('ORG-3 (partial) an org invitation accepted at sign-in lands on the org hub; a refused one returns to its invite page', async () => {
      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: 'org', invitedDriveId: null, invitedPageId: null, connectionId: null,
        invitedOrgId: 'org_nw', orgLandingPath: '/orgs/org_nw/settings',
      });
      const joined = await GET(createCallbackRequest({ code: 'valid-code', state: stateWithInvite() }));
      expect(new URL(joined.headers.get('Location')!).pathname).toBe('/orgs/org_nw/settings');

      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: 'org', invitedDriveId: null, invitedPageId: null, connectionId: null,
        invitedOrgId: null, orgLandingPath: '/invite/ps_orginv_abc', inviteError: 'EMAIL_MISMATCH',
      });
      const refused = await GET(createCallbackRequest({ code: 'valid-code', state: stateWithInvite() }));
      expect(new URL(refused.headers.get('Location')!).pathname).toBe('/invite/ps_orginv_abc');
    });

    it('calls consumeAnyInviteIfPresent with isNewUser=false for existing users when inviteToken is in state', async () => {
      vi.mocked(authRepository.findUserByGoogleId).mockResolvedValue(mockExistingUser as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValue(mockExistingUser as never);
      vi.mocked(authRepository.findUserById).mockResolvedValue(mockExistingUser as never);

      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: 'drive',
        invitedDriveId: 'drive-existing',
        invitedPageId: null,
        connectionId: null, invitedOrgId: null, orgLandingPath: null,
      });

      const request = createCallbackRequest({ code: 'valid-code', state: stateWithInvite() });
      const response = await GET(request);

      expect(consumeAnyInviteIfPresent).toHaveBeenCalledWith(
        expect.objectContaining({ isNewUser: false }),
      );
      const location = response.headers.get('Location')!;
      expect(location).toContain('/d/drive-existing');
      expect(location).toContain('invited=1');
    });

    it('does not redirect to a drive when inviteToken is absent from state', async () => {
      const stateNoInvite = createSignedState({ returnUrl: '/d', platform: 'web' });
      const request = createCallbackRequest({ code: 'valid-code', state: stateNoInvite });
      await GET(request);

      expect(consumeAnyInviteIfPresent).toHaveBeenCalledWith(
        expect.objectContaining({ inviteToken: undefined }),
      );
    });

    it('appends inviteError to returnUrl on EMAIL_MISMATCH (auth still succeeds)', async () => {
      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: null,
        invitedDriveId: null,
        invitedPageId: null,
        connectionId: null, invitedOrgId: null, orgLandingPath: null,
        inviteError: 'EMAIL_MISMATCH',
      });

      const request = createCallbackRequest({ code: 'valid-code', state: stateWithInvite() });
      const response = await GET(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('Location')!;
      expect(location).toContain('inviteError=EMAIL_MISMATCH');
      expect(location).toContain('auth=success');
    });

    it('appends inviteError to returnUrl on TOKEN_CONSUMED', async () => {
      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: null,
        invitedDriveId: null,
        invitedPageId: null,
        connectionId: null, invitedOrgId: null, orgLandingPath: null,
        inviteError: 'TOKEN_CONSUMED',
      });

      const request = createCallbackRequest({ code: 'valid-code', state: stateWithInvite() });
      const response = await GET(request);

      const location = response.headers.get('Location')!;
      expect(location).toContain('inviteError=TOKEN_CONSUMED');
    });

    it('attaches invitedDriveId to desktop deep link when invite is consumed', async () => {
      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: 'drive',
        invitedDriveId: 'drive-desktop-1',
        invitedPageId: null,
        connectionId: null, invitedOrgId: null, orgLandingPath: null,
      });

      const state = createSignedState({
        returnUrl: '/d',
        platform: 'desktop',
        deviceId: 'desktop-dev-123',
        deviceName: 'My Mac',
        inviteToken: 'ps_invite_abc123def456',
      });

      const request = createCallbackRequest({ code: 'valid-code', state });
      const response = await GET(request);

      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain('invitedDriveId=drive-desktop-1');
    });
  });

  describe('desktop failure returns go through the auth-error deep link', () => {
    const desktopState = () =>
      createSignedState({ returnUrl: '/d', platform: 'desktop', deviceId: 'dev-1', deviceName: 'My Mac' });

    it('returns a rate-limited desktop sign-in to the app with the rate_limit code', async () => {
      vi.mocked(checkDistributedRateLimit).mockResolvedValue({
        allowed: false,
        attemptsRemaining: 0,
        retryAfter: 900,
      });

      const response = await GET(createCallbackRequest({ code: 'valid-code', state: desktopState() }));

      expect(response.status).toBe(303);
      expect(response.headers.get('Location')).toBe('pagespace://auth-error?error=rate_limit');
    });

    it('returns a desktop sign-in with no id_token to the app', async () => {
      mockGetToken.mockResolvedValueOnce({ tokens: {} });

      const response = await GET(createCallbackRequest({ code: 'valid-code', state: desktopState() }));

      expect(response.status).toBe(303);
      expect(response.headers.get('Location')).toBe('pagespace://auth-error?error=oauth_error');
    });

    it('returns a desktop sign-in with a null token payload to the app', async () => {
      mockVerifyIdToken.mockResolvedValueOnce({ getPayload: () => null });

      const response = await GET(createCallbackRequest({ code: 'valid-code', state: desktopState() }));

      expect(response.status).toBe(303);
      expect(response.headers.get('Location')).toBe('pagespace://auth-error?error=oauth_error');
    });

    it('returns a desktop sign-in with no email to the app', async () => {
      mockVerifyIdToken.mockResolvedValueOnce({
        getPayload: () => ({ sub: 'google-id-123', name: 'Test User' }),
      });

      const response = await GET(createCallbackRequest({ code: 'valid-code', state: desktopState() }));

      expect(response.status).toBe(303);
      expect(response.headers.get('Location')).toBe('pagespace://auth-error?error=oauth_error');
    });

    it('returns a desktop sign-in whose session fails to validate to the app', async () => {
      vi.mocked(sessionService.validateSession).mockResolvedValueOnce(null as never);

      const response = await GET(createCallbackRequest({ code: 'valid-code', state: desktopState() }));

      expect(response.status).toBe(303);
      expect(response.headers.get('Location')).toBe('pagespace://auth-error?error=oauth_error');
    });

    it('returns a desktop sign-in with a malformed code to the app', async () => {
      const response = await GET(createCallbackRequest({ code: 'bad code!', state: desktopState() }));

      expect(response.status).toBe(303);
      expect(response.headers.get('Location')).toBe('pagespace://auth-error?error=invalid_request');
    });

    it('returns a desktop sign-in to the app when the token exchange throws', async () => {
      // An unexpected failure lands in the outer catch, which reads the platform
      // and app scheme from the verified state.
      mockGetToken.mockRejectedValueOnce(new Error('token exchange failed'));

      const response = await GET(createCallbackRequest({ code: 'valid-code', state: desktopState() }));

      expect(response.status).toBe(303);
      expect(response.headers.get('Location')).toBe('pagespace://auth-error?error=oauth_error');
    });

    it('still ends a rate-limited web sign-in on the sign-in page', async () => {
      vi.mocked(checkDistributedRateLimit).mockResolvedValue({
        allowed: false,
        attemptsRemaining: 0,
        retryAfter: 900,
      });

      const response = await GET(createCallbackRequest({ code: 'valid-code' }));

      expect(response.status).toBe(307);
      expect(response.headers.get('Location')!).toContain('/auth/signin?error=rate_limit');
    });
  });

});
