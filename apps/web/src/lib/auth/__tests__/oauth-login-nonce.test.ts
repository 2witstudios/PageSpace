import { describe, it, expect, afterEach, vi } from 'vitest';

// The nonce helper appends the real session/device cookies through
// cookie-config on a successful match. Mock that module so we can assert the
// calls without pulling in session internals.
vi.mock('../cookie-config', () => ({
  appendSessionCookie: vi.fn((headers: Headers, token: string) => {
    headers.append('Set-Cookie', `ps_session=${token}; Path=/`);
  }),
  createDeviceTokenHandoffCookie: vi.fn(
    (token: string) => `ps_device_token=${token}; Path=/; Max-Age=60`,
  ),
}));

import {
  createLoginNonce,
  appendLoginNonceCookie,
  appendWebSessionIfNonceValid,
  hasValidLoginNonce,
  usesWebSessionNonce,
  deriveOidcNonce,
  consumeOidcNonceIfValid,
  type OAuthLoginProvider,
} from '../oauth-login-nonce';
import { appendSessionCookie, createDeviceTokenHandoffCookie } from '../cookie-config';

const name = (provider: OAuthLoginProvider, prod = false) =>
  `${prod ? '__Host-' : ''}oauth_login_nonce_${provider}`;

/** All Set-Cookie values appended to a Headers object. */
function setCookies(headers: Headers): string[] {
  return headers.getSetCookie();
}

/** The one Set-Cookie for a provider's nonce cookie (by either name form). */
function nonceSetCookie(headers: Headers, provider: OAuthLoginProvider): string | undefined {
  return setCookies(headers).find(
    (c) => c.startsWith(`${name(provider)}=`) || c.startsWith(`${name(provider, true)}=`),
  );
}

/** Parse the nonce ring out of a Set-Cookie string. */
function ringFromSetCookie(setCookie: string): Array<{ n: string; t: number }> {
  const eq = setCookie.indexOf('=');
  const semi = setCookie.indexOf(';');
  const raw = decodeURIComponent(setCookie.slice(eq + 1, semi === -1 ? undefined : semi));
  return JSON.parse(raw);
}

/** Build a Cookie request header carrying a nonce ring for a provider. */
function cookieHeaderFor(
  provider: OAuthLoginProvider,
  entries: Array<{ n: string; t: number }>,
): string {
  return `${name(provider)}=${encodeURIComponent(JSON.stringify(entries))}`;
}

function reqWithCookie(header?: string): Request {
  return new Request('http://localhost/api/auth/google/callback', {
    headers: header ? { cookie: header } : {},
  });
}

describe('oauth-login-nonce', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  describe('usesWebSessionNonce', () => {
    it('is true for browser sign-ins (web, android, default)', () => {
      expect(usesWebSessionNonce('web')).toBe(true);
      expect(usesWebSessionNonce('android')).toBe(true);
      expect(usesWebSessionNonce(undefined)).toBe(true);
    });

    it('is false for the desktop and iOS native handoffs', () => {
      expect(usesWebSessionNonce('desktop')).toBe(false);
      expect(usesWebSessionNonce('ios')).toBe(false);
    });
  });

  describe('createLoginNonce', () => {
    it('returns a url-safe, high-entropy value that differs each call', () => {
      const a = createLoginNonce();
      const b = createLoginNonce();
      expect(a).not.toBe(b);
      expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(a.length).toBeGreaterThanOrEqual(43);
    });
  });

  describe('appendLoginNonceCookie', () => {
    it('names the cookie per provider and uses Lax (no Secure) for Google in dev', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const headers = new Headers();
      appendLoginNonceCookie(headers, reqWithCookie(), 'google', 'nonce-1');

      const cookie = nonceSetCookie(headers, 'google')!;
      expect(cookie.startsWith(`${name('google')}=`)).toBe(true);
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Path=/');
      expect(cookie).toContain('Max-Age=600');
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(cookie).not.toMatch(/Secure/i);
    });

    it('uses the __Host- name and Secure in production', () => {
      vi.stubEnv('NODE_ENV', 'production');
      const headers = new Headers();
      appendLoginNonceCookie(headers, reqWithCookie(), 'google', 'nonce-1');

      const cookie = nonceSetCookie(headers, 'google')!;
      expect(cookie.startsWith(`${name('google', true)}=`)).toBe(true);
      expect(cookie).toMatch(/Secure/i);
      expect(cookie).toMatch(/SameSite=Lax/i);
    });

    it('uses SameSite=None (with Secure) for Apple (cross-site POST) in production', () => {
      vi.stubEnv('NODE_ENV', 'production');
      const headers = new Headers();
      appendLoginNonceCookie(headers, reqWithCookie(), 'apple', 'nonce-1');

      const cookie = nonceSetCookie(headers, 'apple')!;
      expect(cookie.startsWith(`${name('apple', true)}=`)).toBe(true);
      expect(cookie).toMatch(/SameSite=None/i);
      expect(cookie).toMatch(/Secure/i);
    });

    it('falls back to SameSite=Lax for Apple on http dev (None needs Secure)', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const headers = new Headers();
      appendLoginNonceCookie(headers, reqWithCookie(), 'apple', 'nonce-1');

      const cookie = nonceSetCookie(headers, 'apple')!;
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(cookie).not.toMatch(/Secure/i);
    });

    it('appends to the existing ring so concurrent tabs of the same provider coexist', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const existing = [{ n: 'old', t: Date.now() }];
      const headers = new Headers();
      appendLoginNonceCookie(headers, reqWithCookie(cookieHeaderFor('google', existing)), 'google', 'new');

      const ring = ringFromSetCookie(nonceSetCookie(headers, 'google')!);
      expect(ring.map((e) => e.n)).toEqual(['old', 'new']);
    });

    it('caps the ring at the 5 most recent nonces', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const existing = Array.from({ length: 5 }, (_, i) => ({ n: `n${i}`, t: Date.now() }));
      const headers = new Headers();
      appendLoginNonceCookie(headers, reqWithCookie(cookieHeaderFor('google', existing)), 'google', 'newest');

      const ring = ringFromSetCookie(nonceSetCookie(headers, 'google')!);
      expect(ring).toHaveLength(5);
      expect(ring.map((e) => e.n)).toEqual(['n1', 'n2', 'n3', 'n4', 'newest']);
    });
  });

  describe('appendWebSessionIfNonceValid', () => {
    it('on a nonce match: returns true, sets the session, and consumes that nonce', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const ring = [
        { n: 'keep', t: Date.now() },
        { n: 'match', t: Date.now() },
      ];
      const headers = new Headers();
      const bound = appendWebSessionIfNonceValid({
        req: reqWithCookie(cookieHeaderFor('google', ring)),
        headers,
        provider: 'google',
        sessionToken: 'sess-tok',
        webDeviceToken: 'dev-tok',
        stateNonce: 'match',
      });

      expect(bound).toBe(true);
      expect(appendSessionCookie).toHaveBeenCalledWith(headers, 'sess-tok');
      expect(createDeviceTokenHandoffCookie).toHaveBeenCalledWith('dev-tok');
      const remaining = ringFromSetCookie(nonceSetCookie(headers, 'google')!);
      expect(remaining.map((e) => e.n)).toEqual(['keep']);
    });

    it('clears the cookie when the last nonce is consumed', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const headers = new Headers();
      const bound = appendWebSessionIfNonceValid({
        req: reqWithCookie(cookieHeaderFor('google', [{ n: 'only', t: Date.now() }])),
        headers,
        provider: 'google',
        sessionToken: 'sess-tok',
        stateNonce: 'only',
      });

      expect(bound).toBe(true);
      expect(nonceSetCookie(headers, 'google')).toMatch(/Expires=Thu, 01 Jan 1970/i);
    });

    it('omits the device-handoff cookie when no web device token is given', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const headers = new Headers();
      appendWebSessionIfNonceValid({
        req: reqWithCookie(cookieHeaderFor('google', [{ n: 'only', t: Date.now() }])),
        headers,
        provider: 'google',
        sessionToken: 'sess-tok',
        stateNonce: 'only',
      });
      expect(createDeviceTokenHandoffCookie).not.toHaveBeenCalled();
    });

    it('on a mismatch: returns false, sets NO session, and does NOT touch the ring', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const headers = new Headers();
      const bound = appendWebSessionIfNonceValid({
        req: reqWithCookie(cookieHeaderFor('google', [{ n: 'real', t: Date.now() }])),
        headers,
        provider: 'google',
        sessionToken: 'sess-tok',
        stateNonce: 'a-different-nonce',
      });

      expect(bound).toBe(false);
      expect(appendSessionCookie).not.toHaveBeenCalled();
      // No Set-Cookie at all — other in-flight tabs keep their nonces.
      expect(setCookies(headers)).toHaveLength(0);
    });

    it('returns false when the state carries no nonce', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const headers = new Headers();
      const bound = appendWebSessionIfNonceValid({
        req: reqWithCookie(cookieHeaderFor('google', [{ n: 'real', t: Date.now() }])),
        headers,
        provider: 'google',
        sessionToken: 'sess-tok',
        stateNonce: undefined,
      });
      expect(bound).toBe(false);
      expect(appendSessionCookie).not.toHaveBeenCalled();
    });

    it('returns false when the browser sent no nonce cookie', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const headers = new Headers();
      const bound = appendWebSessionIfNonceValid({
        req: reqWithCookie(),
        headers,
        provider: 'google',
        sessionToken: 'sess-tok',
        stateNonce: 'anything',
      });
      expect(bound).toBe(false);
      expect(appendSessionCookie).not.toHaveBeenCalled();
    });

    it('treats an expired nonce as absent (TTL prune)', () => {
      vi.stubEnv('NODE_ENV', 'development');
      const stale = { n: 'stale', t: Date.now() - 11 * 60 * 1000 };
      const headers = new Headers();
      const bound = appendWebSessionIfNonceValid({
        req: reqWithCookie(cookieHeaderFor('google', [stale])),
        headers,
        provider: 'google',
        sessionToken: 'sess-tok',
        stateNonce: 'stale',
      });
      expect(bound).toBe(false);
      expect(appendSessionCookie).not.toHaveBeenCalled();
    });

    it('does not read one provider\'s cookie for the other provider', () => {
      vi.stubEnv('NODE_ENV', 'development');
      // Browser has only the Google cookie; an Apple callback must not match it.
      const headers = new Headers();
      const bound = appendWebSessionIfNonceValid({
        req: reqWithCookie(cookieHeaderFor('google', [{ n: 'g1', t: Date.now() }])),
        headers,
        provider: 'apple',
        sessionToken: 'sess-tok',
        stateNonce: 'g1',
      });
      expect(bound).toBe(false);
    });

    it('does not match across the production __Host- / dev plain name split', () => {
      vi.stubEnv('NODE_ENV', 'production');
      const headers = new Headers();
      // Cookie written under the dev plain name, read while NODE_ENV=production.
      const bound = appendWebSessionIfNonceValid({
        req: reqWithCookie(`${name('google')}=${encodeURIComponent(JSON.stringify([{ n: 'x', t: Date.now() }]))}`),
        headers,
        provider: 'google',
        sessionToken: 'sess-tok',
        stateNonce: 'x',
      });
      expect(bound).toBe(false);
    });
  });

  describe('hasValidLoginNonce', () => {
    it('is true when the ring holds the state nonce, and consumes nothing', () => {
      const req = reqWithCookie(cookieHeaderFor('google', [{ n: 'n-1', t: Date.now() }]));
      expect(hasValidLoginNonce({ req, provider: 'google', stateNonce: 'n-1' })).toBe(true);
      // Read-only: it sets no session and no cookie.
      expect(appendSessionCookie).not.toHaveBeenCalled();
    });

    it('is false when the ring does not hold the state nonce', () => {
      const req = reqWithCookie(cookieHeaderFor('google', [{ n: 'n-1', t: Date.now() }]));
      expect(hasValidLoginNonce({ req, provider: 'google', stateNonce: 'other' })).toBe(false);
    });

    it('is false when the provider cookie is absent', () => {
      expect(hasValidLoginNonce({ req: reqWithCookie(), provider: 'google', stateNonce: 'n-1' })).toBe(
        false,
      );
    });

    it('is false for a missing or non-string state nonce', () => {
      const req = reqWithCookie(cookieHeaderFor('google', [{ n: 'n-1', t: Date.now() }]));
      expect(hasValidLoginNonce({ req, provider: 'google', stateNonce: undefined })).toBe(false);
      expect(hasValidLoginNonce({ req, provider: 'google', stateNonce: '' })).toBe(false);
    });

    it('is scoped per provider (a Google nonce does not satisfy an Apple check)', () => {
      const req = reqWithCookie(cookieHeaderFor('google', [{ n: 'n-1', t: Date.now() }]));
      expect(hasValidLoginNonce({ req, provider: 'apple', stateNonce: 'n-1' })).toBe(false);
    });
  });

  describe('per-provider cookies survive both tab orders', () => {
    // Google (Lax) and Apple (None) use separate cookies, so one provider's
    // sign-in response or callback never rewrites the other's cookie.
    const simulate = (first: OAuthLoginProvider, second: OAuthLoginProvider) => {
      vi.stubEnv('NODE_ENV', 'development');

      // Tab 1: sign in with the first provider — browser gets that cookie.
      const h1 = new Headers();
      appendLoginNonceCookie(h1, reqWithCookie(), first, 'n-first');
      const firstCookie = nonceSetCookie(h1, first)!;
      const firstRing = ringFromSetCookie(firstCookie);

      // Tab 2: sign in with the second provider — the request already carries
      // the first provider's cookie. The response must set ONLY the second
      // provider's cookie and leave the first untouched.
      const h2 = new Headers();
      appendLoginNonceCookie(
        h2,
        reqWithCookie(cookieHeaderFor(first, firstRing)),
        second,
        'n-second',
      );
      expect(nonceSetCookie(h2, second)).toBeDefined();
      expect(nonceSetCookie(h2, first)).toBeUndefined(); // first cookie not rewritten

      // Browser now holds both cookies. Each callback matches its own nonce.
      const bothCookies = `${cookieHeaderFor(first, firstRing)}; ${cookieHeaderFor(second, [{ n: 'n-second', t: Date.now() }])}`;

      const hFirst = new Headers();
      expect(
        appendWebSessionIfNonceValid({
          req: reqWithCookie(bothCookies),
          headers: hFirst,
          provider: first,
          sessionToken: 't',
          stateNonce: 'n-first',
        }),
      ).toBe(true);

      const hSecond = new Headers();
      expect(
        appendWebSessionIfNonceValid({
          req: reqWithCookie(bothCookies),
          headers: hSecond,
          provider: second,
          sessionToken: 't',
          stateNonce: 'n-second',
        }),
      ).toBe(true);
    };

    it('Apple first, then Google', () => simulate('apple', 'google'));
    it('Google first, then Apple', () => simulate('google', 'apple'));
  });

  describe('production sign-in → callback round-trip (real cookie name + attributes)', () => {
    // Exercises the whole flow the way production runs it: mint the cookie at
    // sign-in under the production name and attributes, hand that exact cookie
    // back to the callback, and confirm it lets the web session through.
    const roundTrip = (provider: OAuthLoginProvider) => {
      vi.stubEnv('NODE_ENV', 'production');
      const nonce = 'prod-nonce-value';

      // Sign-in mints the cookie.
      const signinHeaders = new Headers();
      appendLoginNonceCookie(signinHeaders, reqWithCookie(), provider, nonce);
      const setCookie = nonceSetCookie(signinHeaders, provider)!;
      expect(setCookie).toBeDefined();

      // Production attributes: host-only `__Host-` name, Secure, Path=/, HttpOnly.
      expect(setCookie.startsWith(`__Host-oauth_login_nonce_${provider}=`)).toBe(true);
      expect(setCookie).toMatch(/;\s*Secure/i);
      expect(setCookie).toMatch(/;\s*HttpOnly/i);
      expect(setCookie).toMatch(/;\s*Path=\//i);
      // Google's top-level GET callback → Lax; Apple's cross-site POST → None.
      expect(setCookie).toMatch(provider === 'apple' ? /;\s*SameSite=None/i : /;\s*SameSite=Lax/i);

      // The browser sends the cookie back to the callback.
      const ring = ringFromSetCookie(setCookie);
      const callbackHeaders = new Headers();
      const ok = appendWebSessionIfNonceValid({
        req: reqWithCookie(`__Host-oauth_login_nonce_${provider}=${encodeURIComponent(JSON.stringify(ring))}`),
        headers: callbackHeaders,
        provider,
        sessionToken: 'tok',
        stateNonce: nonce,
      });
      expect(ok).toBe(true);
      expect(appendSessionCookie).toHaveBeenCalledTimes(1);
    };

    it('Google: production cookie binds the web session end to end', () => roundTrip('google'));
    it('Apple: production cookie binds the web session end to end', () => roundTrip('apple'));
  });

  describe('deriveOidcNonce', () => {
    it('is deterministic for a given login nonce', () => {
      const n = createLoginNonce();
      expect(deriveOidcNonce(n)).toBe(deriveOidcNonce(n));
    });

    it('is not the login nonce itself and is base64url', () => {
      const n = createLoginNonce();
      const derived = deriveOidcNonce(n);
      expect(derived).not.toBe(n);
      expect(derived).toMatch(/^[A-Za-z0-9_-]+$/);
    });

    it('differs for different login nonces', () => {
      expect(deriveOidcNonce(createLoginNonce())).not.toBe(deriveOidcNonce(createLoginNonce()));
    });
  });

  describe('consumeOidcNonceIfValid (One Tap binding)', () => {
    it('matches when the ring holds the login nonce whose hash the credential carries, and consumes it', () => {
      const loginNonce = createLoginNonce();
      const other = createLoginNonce();
      const req = reqWithCookie(
        cookieHeaderFor('google', [
          { n: other, t: Date.now() },
          { n: loginNonce, t: Date.now() },
        ]),
      );
      const headers = new Headers();

      const ok = consumeOidcNonceIfValid({
        req,
        headers,
        provider: 'google',
        oidcNonce: deriveOidcNonce(loginNonce),
      });

      expect(ok).toBe(true);
      // The matched nonce is removed; the other survives in the re-set ring.
      const setCookie = nonceSetCookie(headers, 'google');
      expect(setCookie).toBeDefined();
      const ring = ringFromSetCookie(setCookie!);
      expect(ring.map((e) => e.n)).toEqual([other]);
    });

    it('clears the cookie when the only nonce is consumed', () => {
      const loginNonce = createLoginNonce();
      const req = reqWithCookie(cookieHeaderFor('google', [{ n: loginNonce, t: Date.now() }]));
      const headers = new Headers();

      const ok = consumeOidcNonceIfValid({
        req,
        headers,
        provider: 'google',
        oidcNonce: deriveOidcNonce(loginNonce),
      });

      expect(ok).toBe(true);
      const setCookie = nonceSetCookie(headers, 'google');
      expect(setCookie).toBeDefined();
      expect(setCookie).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/);
    });

    it.each([['google', /SameSite=Lax/i], ['apple', /SameSite=None/i]] as const)(
      'clears the %s cookie in production with the attributes it was set with',
      (provider, sameSite) => {
        vi.stubEnv('NODE_ENV', 'production');
        const loginNonce = createLoginNonce();
        const headers = new Headers();
        consumeOidcNonceIfValid({
          req: reqWithCookie(`__Host-${cookieHeaderFor(provider, [{ n: loginNonce, t: Date.now() }])}`),
          headers,
          provider,
          oidcNonce: deriveOidcNonce(loginNonce),
        });
        const cleared = headers.getSetCookie().find((cookie) => cookie.startsWith(`__Host-oauth_login_nonce_${provider}=;`));
        expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
        expect(cleared).toMatch(/; Secure/);
        expect(cleared).toMatch(sameSite);
      },
    );

    it('does not match a hash with no corresponding ring entry, and appends no header', () => {
      const req = reqWithCookie(
        cookieHeaderFor('google', [{ n: createLoginNonce(), t: Date.now() }]),
      );
      const headers = new Headers();

      const ok = consumeOidcNonceIfValid({
        req,
        headers,
        provider: 'google',
        oidcNonce: deriveOidcNonce(createLoginNonce()),
      });

      expect(ok).toBe(false);
      expect(headers.getSetCookie()).toHaveLength(0);
    });

    it('rejects a missing or non-string nonce claim', () => {
      const req = reqWithCookie(
        cookieHeaderFor('google', [{ n: createLoginNonce(), t: Date.now() }]),
      );
      const headers = new Headers();

      expect(
        consumeOidcNonceIfValid({ req, headers, provider: 'google', oidcNonce: undefined }),
      ).toBe(false);
      expect(
        consumeOidcNonceIfValid({ req, headers, provider: 'google', oidcNonce: '' }),
      ).toBe(false);
      expect(headers.getSetCookie()).toHaveLength(0);
    });

    it('does not match when the browser has no nonce cookie at all', () => {
      const headers = new Headers();
      const ok = consumeOidcNonceIfValid({
        req: reqWithCookie(),
        headers,
        provider: 'google',
        oidcNonce: deriveOidcNonce(createLoginNonce()),
      });

      expect(ok).toBe(false);
      expect(headers.getSetCookie()).toHaveLength(0);
    });
  });
});
