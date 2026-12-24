import { NextResponse } from 'next/server';
import { createLoginNonce, appendLoginNonceCookie, deriveOidcNonce } from '@/lib/auth/oauth-login-nonce';
import { getClientIP } from '@/lib/auth';
import { validateOrigin } from '@/lib/auth/origin-validation';
import {
  checkDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
} from '@pagespace/lib/security/distributed-rate-limit';

/**
 * Issues the browser-binding nonce for Google One Tap.
 *
 * Mints a login nonce, sets it as the One Tap cookie (its own, separate from the
 * Google redirect sign-in ring), and returns the OIDC nonce (its hash) for the
 * client to pass to `google.accounts.id.initialize`. Google echoes that hash
 * into the credential's `nonce` claim, and the One Tap callback requires the
 * browser to still hold the matching login nonce — tying the credential to the
 * browser that requested it.
 *
 * The redirect sign-in flows carry their login nonce in the signed state; One
 * Tap has no such round trip, so it fetches the nonce here first. The response
 * is same-origin only, rate limited, and never cached.
 */
export async function GET(req: Request) {
  // Same-origin only: a foreign Origin is refused (null = no/own Origin, allowed).
  const originError = validateOrigin(req);
  if (originError) return originError;

  // validateOrigin allows a missing Origin (non-browser clients), but browsers
  // omit Origin on cross-site GET navigations and resource loads (e.g. an <img>
  // pointing here). When the browser does tell us the context, hold it to
  // same-origin so another site can't trigger nonce minting against a visitor's
  // IP. A non-browser client sends no Sec-Fetch-Site and is still allowed.
  const secFetchSite = req.headers.get('sec-fetch-site');
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return NextResponse.json({ error: 'Origin not allowed' }, { status: 403 });
  }

  // Rate limit by IP so the endpoint cannot be used to mint nonces in bulk.
  // Its own generous, non-progressive bucket (ONE_TAP_NONCE): this is fetched on
  // every sign-in/sign-up page view, so a shared IP or a few reloads must not
  // trip the much tighter LOGIN limit.
  const clientIP = getClientIP(req);
  const rateLimit = await checkDistributedRateLimit(
    `oauth:onetap:nonce:ip:${clientIP}`,
    DISTRIBUTED_RATE_LIMITS.ONE_TAP_NONCE,
  );
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many sign-in attempts. Please try again later.' },
      {
        status: 429,
        headers: {
          'Retry-After': String(rateLimit.retryAfter || 900),
          'Cache-Control': 'no-store',
        },
      },
    );
  }

  const loginNonce = createLoginNonce();
  const headers = new Headers();
  appendLoginNonceCookie(headers, req, 'google-one-tap', loginNonce);
  headers.set('Cache-Control', 'no-store');
  return NextResponse.json({ nonce: deriveOidcNonce(loginNonce) }, { headers });
}
