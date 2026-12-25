/**
 * Contract tests for GET /api/auth/google/one-tap/nonce
 *
 * It issues the browser-binding nonce for Google One Tap: a login nonce set as
 * the One Tap cookie (its own, separate from the Google redirect ring), and its
 * hash returned for the client to hand to google.accounts.id.initialize. The
 * response is same-origin only, rate limited, and never cached.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({
  getClientIP: vi.fn(() => '127.0.0.1'),
}));

vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn().mockResolvedValue({ allowed: true, retryAfter: undefined }),
  DISTRIBUTED_RATE_LIMITS: {
    ONE_TAP_NONCE: { maxAttempts: 60, windowMs: 300000, blockDurationMs: 300000, progressiveDelay: false },
  },
}));

import { GET } from '../route';
import { deriveOidcNonce } from '@/lib/auth/oauth-login-nonce';
import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';

const req = (headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/auth/google/one-tap/nonce', { headers });

const oneTapNonceCookie = (res: Response) =>
  res.headers.getSetCookie().find((c) => c.includes('oauth_login_nonce_google-one-tap='));

const ringFromSetCookie = (setCookie: string) => {
  const eq = setCookie.indexOf('=');
  const semi = setCookie.indexOf(';');
  const raw = decodeURIComponent(setCookie.slice(eq + 1, semi === -1 ? undefined : semi));
  return JSON.parse(raw) as Array<{ n: string; t: number }>;
};

describe('GET /api/auth/google/one-tap/nonce', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({ allowed: true, retryAfter: undefined } as never);
    delete process.env.WEB_APP_URL;
  });

  it('returns an OIDC nonce and sets the matching One Tap cookie (not the google ring)', async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);

    const body = (await res.json()) as { nonce: string };
    expect(typeof body.nonce).toBe('string');
    expect(body.nonce).toMatch(/^[A-Za-z0-9_-]+$/);

    // Its own cookie, never the google redirect ring.
    expect(res.headers.getSetCookie().some((c) => /oauth_login_nonce_google=/.test(c))).toBe(false);
    const setCookie = oneTapNonceCookie(res);
    expect(setCookie).toBeDefined();

    const ring = ringFromSetCookie(setCookie!);
    expect(ring).toHaveLength(1);
    // The response carries the HASH; the cookie carries the raw login nonce.
    expect(deriveOidcNonce(ring[0].n)).toBe(body.nonce);
    expect(ring[0].n).not.toBe(body.nonce);
  });

  it('marks the response no-store so the nonce is not cached', async () => {
    const res = await GET(req());
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('issues a fresh nonce on each call', async () => {
    const a = (await (await GET(req())).json()) as { nonce: string };
    const b = (await (await GET(req())).json()) as { nonce: string };
    expect(a.nonce).not.toBe(b.nonce);
  });

  it('returns 429 and sets no nonce cookie when rate limited', async () => {
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({ allowed: false, retryAfter: 600 } as never);

    const res = await GET(req());
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('600');
    expect(oneTapNonceCookie(res)).toBeUndefined();
  });

  it('allows a same-origin request', async () => {
    process.env.WEB_APP_URL = 'http://localhost';
    const res = await GET(req({ origin: 'http://localhost' }));
    expect(res.status).toBe(200);
  });

  it('refuses a cross-origin request', async () => {
    process.env.WEB_APP_URL = 'http://localhost';
    const res = await GET(req({ origin: 'https://evil.example.com' }));
    expect(res.status).toBe(403);
    expect(oneTapNonceCookie(res)).toBeUndefined();
  });

  it('refuses a cross-site request even with no Origin header (Sec-Fetch-Site)', async () => {
    // Browsers omit Origin on cross-site GET navigations and resource loads
    // (e.g. an <img> to this URL), but still send Sec-Fetch-Site.
    const res = await GET(req({ 'sec-fetch-site': 'cross-site' }));
    expect(res.status).toBe(403);
    expect(oneTapNonceCookie(res)).toBeUndefined();
  });

  it('allows a same-origin request that declares Sec-Fetch-Site', async () => {
    const res = await GET(req({ 'sec-fetch-site': 'same-origin' }));
    expect(res.status).toBe(200);
  });
});
