import { z } from 'zod/v4';
import { loggers } from '@pagespace/lib/logging/logger-config';
import {
  checkDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
} from '@pagespace/lib/security/distributed-rate-limit';
import { createSignedState } from '@pagespace/lib/integrations/oauth/oauth-state';
import { getClientIP, isSafeReturnUrl } from '@/lib/auth';
import { INVITE_TOKEN_MAX_LENGTH } from '@/lib/auth/oauth-state';
import { DESKTOP_SHELLS } from '@/lib/auth/desktop-shell';
import { createLoginNonce, appendLoginNonceCookie, usesWebSessionNonce, deriveOidcNonce } from '@/lib/auth/oauth-login-nonce';
import { generatePKCE } from '@pagespace/lib/auth/pkce';

// Length bounds must match verifyOAuthState's oauthStateDataSchema — otherwise
// the server can mint a signed state it will later reject at the callback,
// bouncing users with oauth_error after they complete provider auth.
const googleSigninSchema = z.object({
  returnUrl: z.string().max(2048).optional(),
  platform: z.enum(['web', 'desktop', 'ios', 'android']).optional(),
  shell: z.enum(DESKTOP_SHELLS).optional(),
  deviceId: z.string().min(1).max(128).optional(),
  deviceName: z.string().max(255).optional(),
  inviteToken: z.string().min(1).max(INVITE_TOKEN_MAX_LENGTH).optional(),
  // The desktop app's single-use auth-exchange state (see oauth-state schema).
  // Carried through the signed state and echoed in the return deep link.
  exchangeState: z.string().min(1).max(128).optional(),
});

export async function POST(req: Request) {
  try {
    // Validate required OAuth environment variables
    if (!process.env.GOOGLE_OAUTH_CLIENT_ID || !process.env.GOOGLE_OAUTH_REDIRECT_URI || !process.env.OAUTH_STATE_SECRET) {
      loggers.auth.error('Missing required OAuth environment variables', {
        hasClientId: !!process.env.GOOGLE_OAUTH_CLIENT_ID,
        hasRedirectUri: !!process.env.GOOGLE_OAUTH_REDIRECT_URI,
        hasStateSecret: !!process.env.OAUTH_STATE_SECRET,
      });
      return Response.json(
        { error: 'OAuth not configured' },
        { status: 500 }
      );
    }

    const body = await req.json();
    const validation = googleSigninSchema.safeParse(body);

    if (!validation.success) {
      return Response.json({ errors: validation.error.flatten().fieldErrors }, { status: 400 });
    }

    const { returnUrl, platform, deviceId, deviceName, inviteToken, shell, exchangeState } = validation.data;

    // SECURITY: Validate returnUrl to prevent open redirect attacks
    // An attacker could set returnUrl to an external domain and capture the deviceToken
    if (!isSafeReturnUrl(returnUrl)) {
      loggers.auth.warn('Rejected unsafe returnUrl in OAuth signin', {
        returnUrl,
        clientIP: getClientIP(req),
      });
      return Response.json(
        { error: 'Invalid return URL. Must be a relative path.' },
        { status: 400 }
      );
    }

    // Rate limiting by IP address
    const clientIP = getClientIP(req);

    const ipRateLimit = await checkDistributedRateLimit(
      `oauth:signin:ip:${clientIP}`,
      DISTRIBUTED_RATE_LIMITS.LOGIN
    );
    if (!ipRateLimit.allowed) {
      return Response.json(
        {
          error: 'Too many login attempts from this IP address. Please try again later.',
          retryAfter: ipRateLimit.retryAfter,
        },
        {
          status: 429,
          headers: {
            'Retry-After': String(ipRateLimit.retryAfter || 900),
            'X-RateLimit-Limit': String(DISTRIBUTED_RATE_LIMITS.LOGIN.maxAttempts),
            'X-RateLimit-Remaining': '0',
          },
        }
      );
    }

    const platformValue = platform || 'web';

    // The iOS app signs in natively (/api/auth/google/native); nothing shipped
    // drives this web flow with 'ios'. Refuse it here with a clear message
    // rather than sending the person to Google and failing the return.
    if (platformValue === 'ios') {
      loggers.auth.warn('Google sign-in refused for a native platform', { platform: platformValue });
      return Response.json(
        { error: 'Sign in with Google is not available in this app.' },
        { status: 400 }
      );
    }

    // Only browser sign-ins set a web session, so only they carry the
    // browser-binding nonce. Desktop hands off via a one-time exchange code and
    // gets neither the nonce in the state nor the cookie.
    const loginNonce = usesWebSessionNonce(platformValue) ? createLoginNonce() : null;

    // Create signed state with HMAC-SHA256 + timestamp for tamper protection and expiration.
    const stateParam = createSignedState(
      {
        returnUrl: returnUrl || '/d',
        platform: platformValue,
        ...(shell && { shell }),
        ...(deviceId && { deviceId }),
        ...(deviceName && { deviceName }),
        ...(inviteToken && { inviteToken }),
        ...(loginNonce && { nonce: loginNonce }),
        ...(exchangeState && { exchangeState }),
      },
      process.env.OAUTH_STATE_SECRET!
    );

    // Generate PKCE challenge (code_verifier stored server-side in Postgres via auth_handoff_tokens)
    const pkce = await generatePKCE(stateParam);

    // Generate OAuth URL (PKCE is optional — fails open to null if the DB is unavailable)
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_OAUTH_CLIENT_ID!,
      redirect_uri: process.env.GOOGLE_OAUTH_REDIRECT_URI!,
      response_type: 'code',
      scope: 'openid email profile',
      access_type: 'offline',
      prompt: 'consent',
      state: stateParam,
      // Browser sign-ins carry a login nonce; send Google a hash of it. Google
      // echoes it in the ID token, and the callback requires it to match before
      // completing — tying the returned token to the sign-in that started it.
      ...(loginNonce && { nonce: deriveOidcNonce(loginNonce) }),
      ...(pkce && {
        code_challenge: pkce.codeChallenge,
        code_challenge_method: pkce.codeChallengeMethod,
      }),
    });

    const oauthUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;

    // Google's callback is a top-level GET redirect, so the nonce cookie is Lax.
    const headers = new Headers();
    if (loginNonce) {
      appendLoginNonceCookie(headers, req, 'google', loginNonce);
    }
    return Response.json({ url: oauthUrl }, { headers });

  } catch (error) {
    loggers.auth.error('Google OAuth signin error', error as Error);
    return Response.json({ error: 'An unexpected error occurred.' }, { status: 500 });
  }
}

export async function GET(req: Request) {
  // Web OAuth sign-in is initiated by the POST handler, which sets the
  // browser-binding nonce cookie the callback needs to confirm the sign-in
  // finishes in the browser that started it. A bare GET can't carry that, and
  // nothing in the app links here, so send the browser to the sign-in page to
  // start the flow there.
  const baseUrl = process.env.WEB_APP_URL || process.env.NEXTAUTH_URL || new URL(req.url).origin;
  return Response.redirect(new URL('/auth/signin', baseUrl).toString());
}
