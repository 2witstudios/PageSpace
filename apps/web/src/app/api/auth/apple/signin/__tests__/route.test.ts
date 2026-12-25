/**
 * Contract tests for POST & GET /api/auth/apple/signin
 *
 * Coverage:
 * - Environment variable validation
 * - Input validation (Zod schema)
 * - Return URL safety checks
 * - Rate limiting by IP
 * - OAuth URL generation with signed state parameter
 * - GET redirect flow
 * - Error handling
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock dependencies BEFORE imports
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
  checkDistributedRateLimit: vi.fn().mockResolvedValue({
    allowed: true,
    attemptsRemaining: 4,
    retryAfter: undefined,
  }),
  DISTRIBUTED_RATE_LIMITS: {
    LOGIN: { maxAttempts: 5, windowMs: 900000, progressiveDelay: true },
  },
}));

vi.mock('@/lib/auth', () => ({
  getClientIP: vi.fn().mockReturnValue('127.0.0.1'),
  isSafeReturnUrl: vi.fn().mockReturnValue(true),
}));

import { POST, GET } from '../route';
import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import { getClientIP, isSafeReturnUrl } from '@/lib/auth';
import { deriveOidcNonce } from '@/lib/auth/oauth-login-nonce';
import { loggers } from '@pagespace/lib/logging/logger-config';

const createPostRequest = (
  body: Record<string, unknown> = {},
  additionalHeaders: Record<string, string> = {},
) =>
  new Request('http://localhost/api/auth/apple/signin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...additionalHeaders },
    body: JSON.stringify(body),
  });

const createGetRequest = () =>
  new Request('http://localhost/api/auth/apple/signin', { method: 'GET' });

describe('POST /api/auth/apple/signin', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = {
      ...originalEnv,
      APPLE_SERVICE_ID: 'com.example.app',
      APPLE_REDIRECT_URI: 'https://example.com/api/auth/apple/callback',
      OAUTH_STATE_SECRET: 'test-secret-key-for-hmac',
    };
    vi.mocked(getClientIP).mockReturnValue('127.0.0.1');
    vi.mocked(isSafeReturnUrl).mockReturnValue(true);
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({
      allowed: true,
      attemptsRemaining: 4,
      retryAfter: undefined,
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('environment validation', () => {
    it('returns 500 when APPLE_SERVICE_ID is missing', async () => {
      delete process.env.APPLE_SERVICE_ID;

      const request = createPostRequest({});
      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Apple OAuth not configured');
      expect(loggers.auth.error).toHaveBeenCalledWith(
        'Missing required Apple OAuth environment variables',
        expect.objectContaining({ hasServiceId: false })
      );
    });

    it('returns 500 when APPLE_REDIRECT_URI is missing', async () => {
      delete process.env.APPLE_REDIRECT_URI;

      const request = createPostRequest({});
      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Apple OAuth not configured');
    });

    it('returns 500 when OAUTH_STATE_SECRET is missing', async () => {
      delete process.env.OAUTH_STATE_SECRET;

      const request = createPostRequest({});
      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Apple OAuth not configured');
    });
  });

  describe('input validation', () => {
    it('returns 400 for invalid platform value', async () => {
      const request = createPostRequest({ platform: 'invalid-platform' });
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

    it('accepts valid optional fields', async () => {
      const request = createPostRequest({
        returnUrl: '/d',
        platform: 'web',
        deviceId: 'device-123',
        deviceName: 'My Device',
      });
      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.url).toContain('appleid.apple.com');
    });

    it('accepts request with no body fields (all optional)', async () => {
      const request = createPostRequest({});
      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.url).toContain('https://appleid.apple.com/auth/authorize');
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

  describe('return URL safety', () => {
    it('returns 400 when returnUrl is unsafe', async () => {
      vi.mocked(isSafeReturnUrl).mockReturnValue(false);

      const request = createPostRequest({ returnUrl: 'https://evil.com' });
      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toContain('Invalid return URL');
      expect(loggers.auth.warn).toHaveBeenCalledWith(
        'Rejected unsafe returnUrl in Apple OAuth signin',
        expect.objectContaining({ returnUrl: 'https://evil.com' })
      );
    });

    it('allows safe return URLs', async () => {
      vi.mocked(isSafeReturnUrl).mockReturnValue(true);

      const request = createPostRequest({ returnUrl: '/account' });
      const response = await POST(request);

      expect(response.status).toBe(200);
    });
  });

  describe('rate limiting', () => {
    it('returns 429 when IP rate limit exceeded', async () => {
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
      expect(response.headers.get('X-RateLimit-Remaining')).toBe('0');
    });

    it('uses correct rate limit key format', async () => {
      vi.mocked(getClientIP).mockReturnValue('10.0.0.1');

      const request = createPostRequest({});
      await POST(request);

      expect(checkDistributedRateLimit).toHaveBeenCalledWith(
        'oauth:signin:ip:10.0.0.1',
        { maxAttempts: 5, windowMs: 900000, progressiveDelay: true }
      );
    });

    it('returns default Retry-After when retryAfter is undefined', async () => {
      vi.mocked(checkDistributedRateLimit).mockResolvedValue({
        allowed: false,
        attemptsRemaining: 0,
        retryAfter: undefined,
      });

      const request = createPostRequest({});
      const response = await POST(request);

      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe('900');
    });
  });

  describe('OAuth URL generation', () => {
    it('returns URL with correct Apple OAuth endpoint', async () => {
      const request = createPostRequest({});
      const response = await POST(request);
      const body = await response.json();

      expect(body.url).toContain('https://appleid.apple.com/auth/authorize');
    });

    it('includes required OAuth parameters', async () => {
      const request = createPostRequest({});
      const response = await POST(request);
      const body = await response.json();
      const url = new URL(body.url);

      expect(url.searchParams.get('client_id')).toBe('com.example.app');
      expect(url.searchParams.get('redirect_uri')).toBe('https://example.com/api/auth/apple/callback');
      expect(url.searchParams.get('response_type')).toBe('code id_token');
      expect(url.searchParams.get('scope')).toBe('name email');
      expect(url.searchParams.get('response_mode')).toBe('form_post');
      expect(typeof url.searchParams.get('state')).toBe('string');
      expect(url.searchParams.get('state')!.length).toBeGreaterThan(0);
    });

    it('encodes state with signed HMAC', async () => {
      const request = createPostRequest({ returnUrl: '/account', platform: 'web' });
      const response = await POST(request);
      const body = await response.json();
      const url = new URL(body.url);

      const stateParam = url.searchParams.get('state')!;
      const decoded = JSON.parse(Buffer.from(stateParam, 'base64').toString('utf-8'));

      expect(typeof decoded.data).toBe('object');
      expect(typeof decoded.sig).toBe('string');
      expect(decoded.sig.length).toBeGreaterThan(0);
      expect(decoded.data.returnUrl).toBe('/account');
      expect(decoded.data.platform).toBe('web');
    });

    it('includes deviceId and deviceName in state when provided', async () => {
      const request = createPostRequest({
        returnUrl: '/d',
        platform: 'web',
        deviceId: 'dev-123',
        deviceName: 'iPhone',
      });
      const response = await POST(request);
      const body = await response.json();
      const url = new URL(body.url);

      const stateParam = url.searchParams.get('state')!;
      const decoded = JSON.parse(Buffer.from(stateParam, 'base64').toString('utf-8'));

      expect(decoded.data.deviceId).toBe('dev-123');
      expect(decoded.data.deviceName).toBe('iPhone');
    });

    it('uses defaults when optional fields are not provided', async () => {
      const request = createPostRequest({});
      const response = await POST(request);
      const body = await response.json();
      const url = new URL(body.url);

      const stateParam = url.searchParams.get('state')!;
      const decoded = JSON.parse(Buffer.from(stateParam, 'base64').toString('utf-8'));

      expect(decoded.data.returnUrl).toBe('/d');
      expect(decoded.data.platform).toBe('web');
      expect(decoded.data.deviceId).toBeUndefined();
      expect(decoded.data.deviceName).toBeUndefined();
    });

    it('forwards inviteToken into state when provided', async () => {
      const inviteToken = 'ps_invite_abc123def456ghi789';
      const request = createPostRequest({ inviteToken });
      const response = await POST(request);
      const body = await response.json();
      const url = new URL(body.url);

      const stateParam = url.searchParams.get('state')!;
      const decoded = JSON.parse(Buffer.from(stateParam, 'base64').toString('utf-8'));
      expect(decoded.data.inviteToken).toBe(inviteToken);
    });

    it('omits inviteToken from state when not provided', async () => {
      const request = createPostRequest({});
      const response = await POST(request);
      const body = await response.json();
      const url = new URL(body.url);

      const stateParam = url.searchParams.get('state')!;
      const decoded = JSON.parse(Buffer.from(stateParam, 'base64').toString('utf-8'));
      expect(decoded.data.inviteToken).toBeUndefined();
    });

    // Regression guard for the createSignedState migration: the helper
    // auto-attaches a `timestamp` field that verifyOAuthState requires.
    // Without this, callbacks would reject the state as malformed.
    it('includes timestamp in state', async () => {
      const before = Date.now();
      const request = createPostRequest({});
      const response = await POST(request);
      const body = await response.json();
      const url = new URL(body.url);
      const after = Date.now();

      const stateParam = url.searchParams.get('state')!;
      const decoded = JSON.parse(Buffer.from(stateParam, 'base64').toString('utf-8'));
      expect(typeof decoded.data.timestamp).toBe('number');
      expect(decoded.data.timestamp).toBeGreaterThanOrEqual(before);
      expect(decoded.data.timestamp).toBeLessThanOrEqual(after);
    });
  });

  describe('error handling', () => {
    it('returns 500 on unexpected errors', async () => {
      // Force an error by making req.json() throw
      const badRequest = new Request('http://localhost/api/auth/apple/signin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'not-json',
      });
      const response = await POST(badRequest);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('An unexpected error occurred.');
      expect(loggers.auth.error).toHaveBeenCalledTimes(1);
      expect(vi.mocked(loggers.auth.error).mock.calls[0][0]).toBe('Apple OAuth signin error');
      expect(vi.mocked(loggers.auth.error).mock.calls[0][1]).toBeInstanceOf(Error);
    });
  });

  describe('browser-binding nonce', () => {
    it('sets the Apple login-nonce cookie and embeds a matching nonce in the state', async () => {
      const response = await POST(createPostRequest({ returnUrl: '/d', platform: 'web' }));
      const body = await response.json();

      expect(response.status).toBe(200);

      const nonceCookie = response.headers
        .getSetCookie()
        .find((c) => c.startsWith('oauth_login_nonce_apple='));
      expect(nonceCookie).toBeDefined();
      expect(nonceCookie).toContain('HttpOnly');

      const eq = nonceCookie!.indexOf('=');
      const semi = nonceCookie!.indexOf(';');
      const ring = JSON.parse(
        decodeURIComponent(nonceCookie!.slice(eq + 1, semi)),
      ) as Array<{ n: string }>;

      const stateParam = new URL(body.url).searchParams.get('state')!;
      const decoded = JSON.parse(Buffer.from(stateParam, 'base64').toString('utf-8'));
      expect(decoded.data.nonce).toBe(ring[0].n);
    });

    it('sends Apple a hash of the login nonce as the OIDC nonce, not the login nonce itself', async () => {
      const response = await POST(createPostRequest({ returnUrl: '/d', platform: 'web' }));
      const body = await response.json();

      const nonceCookie = response.headers
        .getSetCookie()
        .find((c) => c.startsWith('oauth_login_nonce_apple='));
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
  });

  describe('platform handling', () => {
    it('refuses an iOS sign-in with a clear message and mints no Apple URL', async () => {
      const response = await POST(
        createPostRequest({ returnUrl: '/d', platform: 'ios', deviceId: 'd1', deviceName: 'Device' }),
      );
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Sign in with Apple is not available in this app.');
      expect(body.url).toBeUndefined();
      expect(
        response.headers.getSetCookie().some((c) => c.startsWith('oauth_login_nonce_apple=')),
      ).toBe(false);
    });

    it('allows a desktop sign-in, embedding the nonce in the signed state without a cookie', async () => {
      const response = await POST(
        createPostRequest({ returnUrl: '/d', platform: 'desktop', deviceId: 'd1', deviceName: 'Device' }),
      );
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.url).toContain('https://appleid.apple.com/auth/authorize');

      // The desktop callback runs in the system browser, which holds no cookie
      // from this request, so desktop binds through the signed state's nonce and
      // no browser cookie is set.
      expect(
        response.headers.getSetCookie().some((c) => c.startsWith('oauth_login_nonce_apple=')),
      ).toBe(false);

      const url = new URL(body.url);
      const decoded = JSON.parse(Buffer.from(url.searchParams.get('state')!, 'base64').toString('utf-8'));
      expect(decoded.data.platform).toBe('desktop');
      expect(typeof decoded.data.nonce).toBe('string');
      // Apple receives the hash of the state's login nonce, not the nonce itself.
      expect(url.searchParams.get('nonce')).toBe(deriveOidcNonce(decoded.data.nonce));
    });

    it('forwards the desktop exchange state into the signed state', async () => {
      const exchangeState = 'a'.repeat(64);
      const response = await POST(
        createPostRequest({ platform: 'desktop', deviceId: 'd1', deviceName: 'Device', exchangeState }),
      );
      const body = await response.json();

      expect(response.status).toBe(200);
      const decoded = JSON.parse(
        Buffer.from(new URL(body.url).searchParams.get('state')!, 'base64').toString('utf-8'),
      );
      expect(decoded.data.exchangeState).toBe(exchangeState);
    });

    it('returns 400 for an exchangeState longer than 128 chars', async () => {
      const response = await POST(createPostRequest({ platform: 'desktop', exchangeState: 'x'.repeat(129) }));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.errors.exchangeState).toBeDefined();
    });
  });
});

describe('GET /api/auth/apple/signin', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = {
      ...originalEnv,
      APPLE_SERVICE_ID: 'com.example.app',
      APPLE_REDIRECT_URI: 'https://example.com/api/auth/apple/callback',
      OAUTH_STATE_SECRET: 'test-secret-key-for-hmac',
      WEB_APP_URL: 'https://example.com',
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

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
    expect(response.headers.get('Location')).not.toContain('appleid.apple.com');
  });

  it('falls back to the request origin when no base URL env vars are set', async () => {
    delete process.env.WEB_APP_URL;
    delete process.env.NEXTAUTH_URL;
    const response = await GET(createGetRequest());
    expect(response.headers.get('Location')).toBe('http://localhost/auth/signin');
  });
});
