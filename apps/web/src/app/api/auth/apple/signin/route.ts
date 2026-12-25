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

// Length bounds must match verifyOAuthState's oauthStateDataSchema — otherwise
// the server can mint a signed state it will later reject at the callback,
// bouncing users with oauth_error after they complete provider auth.
const appleSigninSchema = z.object({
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
    if (
      !process.env.APPLE_SERVICE_ID ||
      !process.env.APPLE_REDIRECT_URI ||
      !process.env.OAUTH_STATE_SECRET
    ) {
      loggers.auth.error('Missing required Apple OAuth environment variables', {
        hasServiceId: !!process.env.APPLE_SERVICE_ID,
        hasRedirectUri: !!process.env.APPLE_REDIRECT_URI,
        hasStateSecret: !!process.env.OAUTH_STATE_SECRET,
      });
      return Response.json(
        { error: 'Apple OAuth not configured' },
        { status: 500 }
      );
    }

    const body = await req.json();
    const validation = appleSigninSchema.safeParse(body);

    if (!validation.success) {
      return Response.json({ errors: validation.error.flatten().fieldErrors }, { status: 400 });
    }

    const { returnUrl, platform, deviceId, deviceName, inviteToken, shell, exchangeState } = validation.data;

    // SECURITY: Validate returnUrl to prevent open redirect attacks
    if (!isSafeReturnUrl(returnUrl)) {
      loggers.auth.warn('Rejected unsafe returnUrl in Apple OAuth signin', {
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

    // Sign in with Apple finishes on the web callback. The browser platforms
    // (web, android) complete there directly; the desktop app completes through
    // a one-time exchange code it opened in the system browser. The iOS app
    // signs in with Apple natively and never drives this web flow, so refuse it
    // here with a clear message rather than failing the return.
    if (platformValue === 'ios') {
      loggers.auth.warn('Apple sign-in refused for a native platform', { platform: platformValue });
      return Response.json(
        { error: 'Sign in with Apple is not available in this app.' },
        { status: 400 }
      );
    }

    // Every sign-in carries a nonce the callback requires the ID token to echo,
    // tying the returned token to the sign-in that started it. Browser sign-ins
    // also bind it to a cookie (set below); the desktop app, whose callback runs
    // in the system browser with no such cookie, binds through the signed state.
    const isBrowserSignIn = usesWebSessionNonce(platformValue);
    const loginNonce = createLoginNonce();

    // Sign state with HMAC-SHA256 + auto-attached timestamp via the shared
    // helper (matches Google signin); verifyOAuthState requires timestamp to
    // accept the state at the callback.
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

    // Generate Apple OAuth URL
    // Note: Apple uses response_mode=form_post which POSTs the authorization response.
    // `nonce` is a hash of this sign-in's login nonce; Apple echoes it in the ID
    // token, and the callback requires it to match before completing — so a token
    // minted for a different sign-in can't finish this one.
    const params = new URLSearchParams({
      client_id: process.env.APPLE_SERVICE_ID!,
      redirect_uri: process.env.APPLE_REDIRECT_URI!,
      response_type: 'code id_token',
      scope: 'name email',
      response_mode: 'form_post',
      nonce: deriveOidcNonce(loginNonce),
      state: stateParam,
    });

    const oauthUrl = `https://appleid.apple.com/auth/authorize?${params.toString()}`;

    // Apple's callback is a cross-site form_post (POST), so the nonce cookie
    // needs SameSite=None (with Secure, https only) to be sent back. Only browser
    // sign-ins get it: the desktop app's callback runs in the system browser,
    // which holds no cookie from this request, so it binds through the signed
    // state instead.
    const headers = new Headers();
    if (isBrowserSignIn) {
      appendLoginNonceCookie(headers, req, 'apple', loginNonce);
    }
    return Response.json({ url: oauthUrl }, { headers });

  } catch (error) {
    loggers.auth.error('Apple OAuth signin error', error as Error);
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
