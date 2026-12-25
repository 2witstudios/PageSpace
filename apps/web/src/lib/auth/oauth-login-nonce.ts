/**
 * Browser-binding nonce for the web OAuth sign-in flow: the sign-in sets a
 * browser-bound cookie and embeds a matching nonce in the signed state; the
 * callback sets the web session only when they match (see
 * {@link appendWebSessionIfNonceValid}). Desktop/iOS carry no nonce.
 *
 * Cookies, per provider (so one never clobbers the other's SameSite):
 * - names: `oauth_login_nonce_{google,apple}`, `__Host-`-prefixed on https.
 * - SameSite: Lax for Google (top-level GET callback), None+Secure for Apple
 *   (cross-site form_post). On http localhost the Apple cookie can't bind.
 * - each cookie holds a ring of up to MAX_RING recent nonces (concurrent tabs);
 *   a matched nonce is dropped from the ring (best-effort, client-side — see
 *   {@link consumeOidcNonceIfValid}) and every nonce lives at most NONCE_TTL_MS.
 */
import { serialize, parse } from 'cookie';
import { randomBytes, createHash } from 'crypto';
import { secureCompare } from '@pagespace/lib/auth/secure-compare';
import { appendSessionCookie, createDeviceTokenHandoffCookie } from './cookie-config';

/**
 * The browser-binding flows, each with its OWN cookie so they never evict one
 * another. `google` and `apple` are the redirect sign-ins; `google-one-tap` is
 * Google One Tap, kept separate so opening the sign-in page (which mints a
 * `google` nonce) cannot push a One Tap nonce already in flight out of its ring.
 */
export type OAuthLoginProvider = 'google' | 'apple' | 'google-one-tap';

/**
 * Whether a sign-in on this platform gets a web session (and so uses the nonce).
 * Everything except the desktop and iOS native handoffs does — web and android
 * both finish in a browser where a session cookie is set.
 */
export function usesWebSessionNonce(platform: string | undefined): boolean {
  return platform !== 'desktop' && platform !== 'ios';
}

const NONCE_COOKIE_BASE = 'oauth_login_nonce';
const MAX_RING = 5;
const NONCE_TTL_MS = 10 * 60 * 1000;
const NONCE_MAX_AGE_S = 10 * 60;

interface NonceEntry {
  /** The nonce value. */
  n: string;
  /** Mint time (ms epoch), for TTL pruning. */
  t: number;
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/** Apple's callback is a cross-site POST; Google's is a top-level GET. */
function isCrossSite(provider: OAuthLoginProvider): boolean {
  return provider === 'apple';
}

/**
 * Per-provider cookie name: `__Host-`-prefixed on https; plain name where Secure
 * can't apply (http dev). Separate names keep Google's Lax cookie and Apple's
 * None cookie from clobbering each other.
 */
function cookieName(provider: OAuthLoginProvider): string {
  const base = `${NONCE_COOKIE_BASE}_${provider}`;
  return isProduction() ? `__Host-${base}` : base;
}

export function createLoginNonce(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * The OIDC `nonce` to send a provider: a hash of this sign-in's login nonce, not
 * the login nonce itself. The provider echoes it back in the ID token, and the
 * callback requires it to equal the hash of the login nonce carried in the
 * signed state — tying the returned token to the sign-in that started it.
 *
 * The hash is what the provider echoes into the ID token. The raw login nonce
 * is not kept from the provider or from logs, though: it also rides in the
 * signed (not encrypted) `state`, so it is readable there and in any
 * callback-URL log. The binding's security rests on the browser holding that
 * same login nonce in its cookie, not on the nonce being secret.
 */
export function deriveOidcNonce(loginNonce: string): string {
  return createHash('sha256').update(loginNonce).digest('base64url');
}

/**
 * One Tap binding: the credential Google returns carries an OIDC `nonce` claim
 * equal to the hash (see {@link deriveOidcNonce}) of a login nonce we issued and
 * set as the browser's per-provider cookie. Confirm the browser still holds the
 * matching login nonce — proving the credential came back to the browser that
 * requested it — then drop that nonce from the ring (re-setting the survivors,
 * or clearing the cookie when none remain) and return true, so this browser is
 * not offered the same nonce again.
 *
 * Note: removal is client-side only — there is no server-side record of used
 * nonces, so enforcement rests on the browser applying the Set-Cookie. Two
 * requests that carry the same ring before either response lands (a concurrent
 * replay within the short TTL) can both match. The binding still ties a
 * credential to the browser that requested it, which is the goal here; it is
 * not a server-enforced one-time token.
 *
 * With no match it appends no header and leaves the ring intact, returning
 * false, so other in-flight prompts keep their nonces. Unlike the redirect flow
 * there is no signed state here, so the browser cookie is the only binding.
 */
export function consumeOidcNonceIfValid(params: {
  req: Request;
  headers: Headers;
  provider: OAuthLoginProvider;
  oidcNonce: unknown;
}): boolean {
  const { req, headers, provider, oidcNonce } = params;
  if (typeof oidcNonce !== 'string' || oidcNonce.length === 0) return false;
  const ring = readRing(req, provider);
  const matchIndex = ring.findIndex((e) => secureCompare(deriveOidcNonce(e.n), oidcNonce));
  if (matchIndex === -1) return false;

  const remaining = ring.filter((_, i) => i !== matchIndex);
  headers.append(
    'Set-Cookie',
    remaining.length ? serializeRing(remaining, provider) : clearCookie(provider),
  );
  return true;
}

function readRing(req: Request, provider: OAuthLoginProvider): NonceEntry[] {
  const header = req.headers.get('cookie');
  if (!header) return [];
  const raw = parse(header)[cookieName(provider)];
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed
      .filter(
        (e): e is NonceEntry =>
          !!e && typeof e === 'object' && typeof (e as NonceEntry).n === 'string' && typeof (e as NonceEntry).t === 'number',
      )
      .filter((e) => now - e.t < NONCE_TTL_MS);
  } catch {
    return [];
  }
}

/**
 * Apple's cross-site POST callback needs None (+Secure); Google's top-level GET works with Lax.
 * None without Secure is invalid, so fall back to Lax on http dev.
 */
function sameSiteFor(provider: OAuthLoginProvider): 'none' | 'lax' {
  return isCrossSite(provider) && isProduction() ? 'none' : 'lax';
}

function serializeRing(ring: NonceEntry[], provider: OAuthLoginProvider): string {
  const prod = isProduction();
  return serialize(cookieName(provider), JSON.stringify(ring), {
    httpOnly: true,
    // __Host- and SameSite=None both require Secure; only set it on https (prod).
    secure: prod,
    sameSite: sameSiteFor(provider),
    path: '/',
    maxAge: NONCE_MAX_AGE_S,
  });
}

function clearCookie(provider: OAuthLoginProvider): string {
  return serialize(cookieName(provider), '', {
    httpOnly: true,
    secure: isProduction(),
    sameSite: sameSiteFor(provider),
    path: '/',
    expires: new Date(0),
  });
}

/**
 * Append the browser-binding nonce cookie at sign-in, under the provider's own
 * cookie name. Carries a capped ring of recent nonces (so concurrent tabs of the
 * same provider coexist); the provider also picks the SameSite policy.
 */
export function appendLoginNonceCookie(
  headers: Headers,
  req: Request,
  provider: OAuthLoginProvider,
  nonce: string,
): void {
  const ring = [...readRing(req, provider), { n: nonce, t: Date.now() }].slice(-MAX_RING);
  headers.append('Set-Cookie', serializeRing(ring, provider));
}

/**
 * Read-only check: does the browser's per-provider nonce cookie hold the signed
 * state's nonce? Consumes nothing and writes no header, so the callback can
 * check it first — before the account work runs — and only then go on. The
 * session itself is still set by {@link appendWebSessionIfNonceValid}, which
 * re-checks and consumes the nonce.
 */
export function hasValidLoginNonce(params: {
  req: Request;
  provider: OAuthLoginProvider;
  stateNonce: unknown;
}): boolean {
  const { req, provider, stateNonce } = params;
  if (typeof stateNonce !== 'string' || stateNonce.length === 0) return false;
  return readRing(req, provider).some((e) => secureCompare(e.n, stateNonce));
}

/**
 * Sets the web session in the OAuth callbacks, and the only place that does.
 * Checks the signed state's nonce against the browser's per-provider cookie; on
 * a match it consumes that nonce (re-setting the surviving ring, or clearing the
 * cookie when none remain) and appends the session + logged-in + optional
 * device-handoff cookies, then returns true. Each nonce is single-use.
 *
 * With no match it appends no session and no cookie header, leaving the ring as
 * it is so other in-flight tabs keep their nonces, and returns false.
 */
export function appendWebSessionIfNonceValid(params: {
  req: Request;
  headers: Headers;
  provider: OAuthLoginProvider;
  sessionToken: string;
  webDeviceToken?: string;
  stateNonce: unknown;
}): boolean {
  const { req, headers, provider, sessionToken, webDeviceToken, stateNonce } = params;
  const ring = readRing(req, provider);
  const matchIndex =
    typeof stateNonce === 'string' && stateNonce.length > 0
      ? ring.findIndex((e) => secureCompare(e.n, stateNonce))
      : -1;

  if (matchIndex === -1) {
    // No match: set no session and leave the ring alone (clearing it here would
    // also be dropped by the caller's header-less redirect, and would break
    // other open tabs mid-flow).
    return false;
  }

  const remaining = ring.filter((_, i) => i !== matchIndex);
  headers.append(
    'Set-Cookie',
    remaining.length ? serializeRing(remaining, provider) : clearCookie(provider),
  );
  appendSessionCookie(headers, sessionToken);
  if (webDeviceToken) {
    headers.append('Set-Cookie', createDeviceTokenHandoffCookie(webDeviceToken));
  }
  return true;
}
