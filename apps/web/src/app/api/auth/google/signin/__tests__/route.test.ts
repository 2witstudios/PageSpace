/**
 * Contract tests for POST and GET /api/auth/google/signin
 *
 * Tests the Google OAuth initiation endpoint that generates the OAuth URL.
 * Verifies the Request -> Response contract and boundary obligations.
 *
 * Coverage:
 * - POST: Environment validation (missing CLIENT_ID, REDIRECT_URI, STATE_SECRET)
 * - POST: Input validation (returnUrl, platform, deviceId, deviceName)
 * - POST: Unsafe returnUrl rejection
 * - POST: Rate limiting
 * - POST: Signed state generation with HMAC
 * - POST: OAuth URL generation with correct parameters
 * - POST: Error handling
 * - GET: Environment validation
 * - GET: Rate limiting
 * - GET: OAuth URL redirect
 * - GET: Error handling
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    auth: {
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    },
  },
}));

vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn(),
  DISTRIBUTED_RATE_LIMITS: {
    LOGIN: {
      maxAttempts: 5,
      windowMs: 900000,
      blockDurationMs: 900000,
      progressiveDelay: true,
    },
  },
}));

vi.mock('@/lib/auth', () => ({
  getClientIP: vi.fn(() => '127.0.0.1'),
  isSafeReturnUrl: vi.fn(() => true),
}));

import { POST, GET } from '../route';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import { getClientIP, isSafeReturnUrl } from '@/lib/auth';
import { deriveOidcNonce } from '@/lib/auth/oauth-login-nonce';

const createPostRequest = (
  payload: Record<string, unknown>,
  additionalHeaders: Record<string, string> = {}
) => {
  return new Request('http://localhost/api/auth/google/signin', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...additionalHeaders,
    },
    body: JSON.stringify(payload),
  });
};

const createGetRequest = () => {
  return new Request('http://localhost/api/auth/google/signin', {
    method: 'GET',
  });
};

describe('/api/auth/google/signin', () => {
  const originalEnv = {
    GOOGLE_OAUTH_CLIENT_ID: process.env.GOOGLE_OAUTH_CLIENT_ID,
    GOOGLE_OAUTH_REDIRECT_URI: process.env.GOOGLE_OAUTH_REDIRECT_URI,
    OAUTH_STATE_SECRET: process.env.OAUTH_STATE_SECRET,
    WEB_APP_URL: process.env.WEB_APP_URL,
    NEXTAUTH_URL: process.env.NEXTAUTH_URL,
  };

  beforeEach(() => {
    vi.resetAllMocks();

    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_OAUTH_REDIRECT_URI = 'http://localhost/api/auth/google/callback';
    process.env.OAUTH_STATE_SECRET = 'test-oauth-state-secret';
    process.env.WEB_APP_URL = 'https://example.com';
    process.env.NEXTAUTH_URL = 'https://example.com';

    vi.mocked(checkDistributedRateLimit).mockResolvedValue({ allowed: true, attemptsRemaining: 5 });
    vi.mocked(getClientIP).mockReturnValue('127.0.0.1');
    vi.mocked(isSafeReturnUrl).mockReturnValue(true);
  });

  afterEach(() => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = originalEnv.GOOGLE_OAUTH_CLIENT_ID;
    process.env.GOOGLE_OAUTH_REDIRECT_URI = originalEnv.GOOGLE_OAUTH_REDIRECT_URI;
    process.env.OAUTH_STATE_SECRET = originalEnv.OAUTH_STATE_SECRET;
    process.env.WEB_APP_URL = originalEnv.WEB_APP_URL;
    process.env.NEXTAUTH_URL = originalEnv.NEXTAUTH_URL;
  });

  describe('POST /api/auth/google/signin', () => {
    describe('environment validation', () => {
      it('returns 500 when GOOGLE_OAUTH_CLIENT_ID is missing', async () => {
        delete process.env.GOOGLE_OAUTH_CLIENT_ID;

        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(500);
        expect(body.error).toContain('not configured');
      });

      it('returns 500 when GOOGLE_OAUTH_REDIRECT_URI is missing', async () => {
        delete process.env.GOOGLE_OAUTH_REDIRECT_URI;

        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(500);
        expect(body.error).toContain('not configured');
      });

      it('returns 500 when OAUTH_STATE_SECRET is missing', async () => {
        delete process.env.OAUTH_STATE_SECRET;

        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(500);
        expect(body.error).toContain('not configured');
      });
    });

    describe('input validation', () => {
      // Was `platform: 'android'`. Android became a legal client in Phase B of
      // the Android parity epic — the enum rejecting it is precisely why no
      // server path could emit the `pagespace://` handoff for Android.
      it('returns 400 for invalid platform', async () => {
        const request = createPostRequest({ platform: 'symbian' });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.errors.platform).toEqual([
          'Invalid option: expected one of "web"|"desktop"|"ios"|"android"',
        ]);
      });

      it('accepts android as a platform', async () => {
        const request = createPostRequest({ platform: 'android' });
        const response = await POST(request);

        expect(response.status).toBe(200);
      });

      it('refuses ios with a clear message and mints no Google URL', async () => {
        const request = createPostRequest({ platform: 'ios' });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.error).toBe('Sign in with Google is not available in this app.');
        expect(body.url).toBeUndefined();
      });

      it('accepts valid optional fields', async () => {
        const request = createPostRequest({
          returnUrl: '/account',
          platform: 'desktop',
          deviceId: 'device-123',
          deviceName: 'My Mac',
        });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.url).toContain('accounts.google.com');
      });

      it('accepts empty body', async () => {
        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.url).toContain('https://accounts.google.com/o/oauth2/v2/auth');
      });

      // Regression guard: signin bounds must match verifyOAuthState so the
      // server never mints a state it will later reject at the callback.
      it('returns 400 for returnUrl longer than 2048 chars', async () => {
        const request = createPostRequest({ returnUrl: '/' + 'a'.repeat(2048) });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.errors.returnUrl).toBeDefined();
      });

      it('returns 400 for deviceId longer than 128 chars', async () => {
        const request = createPostRequest({ deviceId: 'x'.repeat(129) });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.errors.deviceId).toBeDefined();
      });

      it('returns 400 for empty deviceId', async () => {
        const request = createPostRequest({ deviceId: '' });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.errors.deviceId).toBeDefined();
      });

      it('returns 400 for deviceName longer than 255 chars', async () => {
        const request = createPostRequest({ deviceName: 'n'.repeat(256) });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.errors.deviceName).toBeDefined();
      });

      it('returns 400 for inviteToken longer than 128 chars', async () => {
        const request = createPostRequest({ inviteToken: 'ps_invite_' + 'x'.repeat(120) });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.errors.inviteToken).toBeDefined();
      });

      it('returns 400 for empty inviteToken', async () => {
        const request = createPostRequest({ inviteToken: '' });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.errors.inviteToken).toBeDefined();
      });
    });

    describe('unsafe returnUrl rejection', () => {
      it('returns 400 when returnUrl is unsafe', async () => {
        vi.mocked(isSafeReturnUrl).mockReturnValue(false);

        const request = createPostRequest({ returnUrl: 'https://evil.com' });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.error).toContain('Invalid return URL');
      });

      it('logs warning when returnUrl is rejected', async () => {
        vi.mocked(isSafeReturnUrl).mockReturnValue(false);

        const request = createPostRequest({ returnUrl: 'https://evil.com' });
        await POST(request);

        expect(loggers.auth.warn).toHaveBeenCalledWith(
          'Rejected unsafe returnUrl in OAuth signin',
          { returnUrl: 'https://evil.com', clientIP: '127.0.0.1' }
        );
      });
    });

    describe('rate limiting', () => {
      it('returns 429 when rate limit exceeded', async () => {
        vi.mocked(checkDistributedRateLimit).mockResolvedValue({
          allowed: false,
          attemptsRemaining: 0,
          retryAfter: 900,
        });

        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(429);
        expect(body.error).toContain('Too many login attempts');
        expect(body.retryAfter).toBe(900);
        expect(response.headers.get('Retry-After')).toBe('900');
      });

      it('includes rate limit headers when exceeded with no retryAfter', async () => {
        vi.mocked(checkDistributedRateLimit).mockResolvedValue({
          allowed: false,
          attemptsRemaining: 0,
          retryAfter: undefined,
        });

        const request = createPostRequest({});
        const response = await POST(request);

        expect(response.headers.get('Retry-After')).toBe('900');
        expect(response.headers.get('X-RateLimit-Remaining')).toBe('0');
      });
    });

    describe('OAuth URL generation', () => {
      it('returns OAuth URL with correct base', async () => {
        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.url).toContain('https://accounts.google.com/o/oauth2/v2/auth');
      });

      it('includes correct OAuth parameters', async () => {
        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        const url = new URL(body.url);
        expect(url.searchParams.get('client_id')).toBe('test-client-id');
        expect(url.searchParams.get('redirect_uri')).toBe('http://localhost/api/auth/google/callback');
        expect(url.searchParams.get('response_type')).toBe('code');
        expect(url.searchParams.get('scope')).toBe('openid email profile');
        expect(url.searchParams.get('access_type')).toBe('offline');
        expect(url.searchParams.get('prompt')).toBe('consent');
      });

      it('includes signed state parameter', async () => {
        const request = createPostRequest({ returnUrl: '/account', platform: 'desktop', deviceId: 'dev-1' });
        const response = await POST(request);
        const body = await response.json();

        const url = new URL(body.url);
        const stateParam = url.searchParams.get('state');
        expect(typeof stateParam).toBe('string');
        expect(stateParam!.length).toBeGreaterThan(0);

        // Decode and verify state structure
        const decoded = JSON.parse(Buffer.from(stateParam!, 'base64').toString('utf-8'));
        expect(typeof decoded.data).toBe('object');
        expect(typeof decoded.sig).toBe('string');
        expect(decoded.data.returnUrl).toBe('/account');
        expect(decoded.data.platform).toBe('desktop');
        expect(decoded.data.deviceId).toBe('dev-1');
      });

      it('includes deviceName in state when provided', async () => {
        const request = createPostRequest({ deviceId: 'dev-1', deviceName: 'My Mac' });
        const response = await POST(request);
        const body = await response.json();

        const url = new URL(body.url);
        const stateParam = url.searchParams.get('state');
        const decoded = JSON.parse(Buffer.from(stateParam!, 'base64').toString('utf-8'));
        expect(decoded.data.deviceName).toBe('My Mac');
      });

      it('forwards the desktop exchange state into the signed state', async () => {
        const exchangeState = 'a'.repeat(64);
        const request = createPostRequest({ platform: 'desktop', deviceId: 'dev-1', exchangeState });
        const response = await POST(request);
        const body = await response.json();

        const url = new URL(body.url);
        const decoded = JSON.parse(
          Buffer.from(url.searchParams.get('state')!, 'base64').toString('utf-8'),
        );
        expect(decoded.data.exchangeState).toBe(exchangeState);
      });

      it('omits the exchange state from the signed state when not provided', async () => {
        const request = createPostRequest({ platform: 'desktop', deviceId: 'dev-1' });
        const response = await POST(request);
        const body = await response.json();

        const url = new URL(body.url);
        const decoded = JSON.parse(
          Buffer.from(url.searchParams.get('state')!, 'base64').toString('utf-8'),
        );
        expect(decoded.data.exchangeState).toBeUndefined();
      });

      it('omits deviceId from state when not provided', async () => {
        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        const url = new URL(body.url);
        const stateParam = url.searchParams.get('state');
        const decoded = JSON.parse(Buffer.from(stateParam!, 'base64').toString('utf-8'));
        expect(decoded.data.deviceId).toBeUndefined();
      });

      it('forwards inviteToken into state when provided', async () => {
        const inviteToken = 'ps_invite_abc123def456ghi789';
        const request = createPostRequest({ inviteToken });
        const response = await POST(request);
        const body = await response.json();

        const url = new URL(body.url);
        const stateParam = url.searchParams.get('state');
        const decoded = JSON.parse(Buffer.from(stateParam!, 'base64').toString('utf-8'));
        expect(decoded.data.inviteToken).toBe(inviteToken);
      });

      it('omits inviteToken from state when not provided', async () => {
        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        const url = new URL(body.url);
        const stateParam = url.searchParams.get('state');
        const decoded = JSON.parse(Buffer.from(stateParam!, 'base64').toString('utf-8'));
        expect(decoded.data.inviteToken).toBeUndefined();
      });

      it('defaults returnUrl to /d and platform to web', async () => {
        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        const url = new URL(body.url);
        const stateParam = url.searchParams.get('state');
        const decoded = JSON.parse(Buffer.from(stateParam!, 'base64').toString('utf-8'));
        expect(decoded.data.returnUrl).toBe('/d');
        expect(decoded.data.platform).toBe('web');
      });
    });

    describe('error handling', () => {
      it('returns 500 on unexpected exception', async () => {
        vi.mocked(checkDistributedRateLimit).mockRejectedValueOnce(new Error('Redis error'));

        const request = createPostRequest({});
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(500);
        expect(body.error).toContain('unexpected error');
        expect(loggers.auth.error).toHaveBeenCalledWith(
          'Google OAuth signin error',
          new Error('Redis error')
        );
      });
    });

    describe('browser-binding nonce', () => {
      it('sets the Google login-nonce cookie and embeds a matching nonce in the state', async () => {
        const request = createPostRequest({ returnUrl: '/d', platform: 'web' });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(200);

        // A Google-named nonce cookie is set (plain name under test's non-prod env).
        const setCookies = response.headers.getSetCookie();
        const nonceCookie = setCookies.find((c) => c.startsWith('oauth_login_nonce_google='));
        expect(nonceCookie).toBeDefined();
        expect(nonceCookie).toContain('HttpOnly');
        expect(nonceCookie).toMatch(/SameSite=Lax/i);

        // The same nonce rides in the signed state, so the callback can bind them.
        const eq = nonceCookie!.indexOf('=');
        const semi = nonceCookie!.indexOf(';');
        const ring = JSON.parse(
          decodeURIComponent(nonceCookie!.slice(eq + 1, semi)),
        ) as Array<{ n: string }>;
        const cookieNonce = ring[0].n;

        const stateParam = new URL(body.url).searchParams.get('state')!;
        const decoded = JSON.parse(Buffer.from(stateParam, 'base64').toString('utf-8'));
        expect(decoded.data.nonce).toBe(cookieNonce);
      });

      it('sends Google a hash of the login nonce as the OIDC nonce, not the login nonce itself', async () => {
        const response = await POST(createPostRequest({ returnUrl: '/d', platform: 'web' }));
        const body = await response.json();

        const nonceCookie = response.headers
          .getSetCookie()
          .find((c) => c.startsWith('oauth_login_nonce_google='));
        const eq = nonceCookie!.indexOf('=');
        const semi = nonceCookie!.indexOf(';');
        const ring = JSON.parse(
          decodeURIComponent(nonceCookie!.slice(eq + 1, semi)),
        ) as Array<{ n: string }>;
        const loginNonce = ring[0].n;

        const oidcNonce = new URL(body.url).searchParams.get('nonce');
        expect(oidcNonce).toBe(deriveOidcNonce(loginNonce));
        expect(oidcNonce).not.toBe(loginNonce);
      });

      it('sends no OIDC nonce for a desktop sign-in', async () => {
        const response = await POST(
          createPostRequest({ returnUrl: '/d', platform: 'desktop', deviceId: 'd1', deviceName: 'Mac' }),
        );
        const body = await response.json();

        expect(new URL(body.url).searchParams.get('nonce')).toBeNull();
      });

      it('sets no nonce cookie and embeds no nonce for a desktop sign-in', async () => {
        // Desktop hands off via an exchange code and sets no web session, so it
        // carries no nonce.
        const request = createPostRequest({ returnUrl: '/d', platform: 'desktop', deviceId: 'd1', deviceName: 'Mac' });
        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(
          response.headers.getSetCookie().some((c) => c.startsWith('oauth_login_nonce_google=')),
        ).toBe(false);
        const stateParam = new URL(body.url).searchParams.get('state')!;
        const decoded = JSON.parse(Buffer.from(stateParam, 'base64').toString('utf-8'));
        expect(decoded.data.nonce).toBeUndefined();
      });
    });
  });

  describe('GET /api/auth/google/signin', () => {
    // The GET handler no longer initiates OAuth (a bare GET can't set the
    // browser-binding nonce cookie the POST flow needs); it redirects to the
    // sign-in page so the flow starts there.
    it('redirects to the sign-in page', async () => {
      const response = await GET(createGetRequest());
      expect([302, 307]).toContain(response.status);
      expect(response.headers.get('Location')).toBe('https://example.com/auth/signin');
    });

    it('does not call out to the OAuth provider', async () => {
      const response = await GET(createGetRequest());
      expect(response.headers.get('Location')).not.toContain('accounts.google.com');
    });

    it('falls back to the request origin when no base URL env vars are set', async () => {
      delete process.env.WEB_APP_URL;
      delete process.env.NEXTAUTH_URL;
      const response = await GET(createGetRequest());
      expect(response.headers.get('Location')).toBe('http://localhost/auth/signin');
    });
  });
});
