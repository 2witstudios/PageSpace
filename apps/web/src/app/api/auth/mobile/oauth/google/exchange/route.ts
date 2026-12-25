/**
 * Mobile Google OAuth Token Exchange Endpoint
 *
 * This endpoint accepts an ID token from the iOS Google Sign-In SDK,
 * verifies it server-side, and returns an opaque session token.
 *
 * Flow:
 * 1. iOS app uses GoogleSignIn SDK to authenticate user
 * 2. iOS app receives Google ID token
 * 3. iOS app sends ID token to this endpoint
 * 4. Server verifies ID token with Google
 * 5. Server creates/links user account
 * 6. Server returns an opaque session token (device tokens handle refresh on mobile)
 *
 * Security Model:
 *
 * This endpoint uses the "ID Token Flow" rather than the "Authorization Code Flow".
 * The security model differs from web OAuth in several important ways:
 *
 * 1. **No State Parameter Required**:
 *    - Web OAuth uses state parameter to prevent CSRF attacks during redirects
 *    - Mobile ID token flow has no redirect - iOS app directly sends ID token to this endpoint
 *    - The ID token itself is cryptographically signed by Google and includes audience claim
 *    - We verify the token signature and audience server-side, making state parameter unnecessary
 *
 * 2. **CSRF Protection for Subsequent Requests**:
 *    - While state parameter isn't needed for token exchange, subsequent API requests need CSRF protection
 *    - We generate and return a CSRF token tied to the user's session
 *    - Mobile client must include this CSRF token in X-CSRF-Token header for state-changing operations
 *    - CSRF token is derived from sessionId (userId + tokenVersion + iat) to prevent forgery
 *
 * 3. **Token Verification as Security Boundary**:
 *    - Google's ID token signature verification is the primary security control
 *    - We verify: signature validity, issuer (accounts.google.com), audience (our client ID), expiration
 *    - If verification passes, we trust the claims (sub, email, email_verified, etc.)
 *    - No additional OAuth callback validation needed since there's no callback
 *
 * 4. **Rate Limiting as Defense in Depth**:
 *    - Dual rate limiting prevents abuse: IP-based (5/15min) and OAuth-specific (10/5min)
 *    - OAuth rate limit prevents resource exhaustion from invalid token spam
 *    - Both limits reset on successful authentication
 *
 * References:
 * - Google Sign-In iOS: https://developers.google.com/identity/sign-in/ios
 * - OAuth 2.0 for Native Apps (RFC 8252): https://tools.ietf.org/html/rfc8252
 * - ID Token Verification: https://developers.google.com/identity/protocols/oauth2/openid-connect#validatinganidtoken
 */

import { z } from 'zod/v4';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { validateOrCreateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';
import { authRepository } from '@/lib/repositories/auth-repository';
import {
  checkDistributedRateLimit,
  resetDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
} from '@pagespace/lib/security/distributed-rate-limit';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { maskEmail } from '@pagespace/lib/audit/mask-email';
import { trackAuthEvent } from '@pagespace/lib/monitoring/activity-tracker';
import { verifyOAuthIdToken, createOrLinkOAuthUser } from '@pagespace/lib/auth/oauth-utils';
import { classifyGoogleAzp } from '@/lib/auth/google-azp';
import { OAuthProvider } from '@pagespace/lib/auth/oauth-types';
import type { MobileOAuthResponse } from '@pagespace/lib/auth/oauth-types';
import { getClientIP } from '@/lib/auth';
import { createSessionCookie } from '@/lib/auth/cookie-config';
import { resolveGoogleAvatarImage } from '@/lib/auth/google-avatar';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { autoJoinVerifiedDomainAfterSignIn } from '@/lib/orgs/domain-auto-join';
import { ceremonyAuthentication } from '@pagespace/lib/auth/authentication-evidence';

const oauthExchangeSchema = z.object({
  idToken: z.string().min(1, 'ID token is required'),
  deviceId: z.string().min(1, { message: 'Device identifier is required' }),
  platform: z.enum(['ios', 'android', 'desktop']).default('ios'),
  deviceName: z.string().optional(),
  appVersion: z.string().optional(),
  deviceToken: z.string().optional(),
  // Note: state parameter not needed for ID token flow
  // CSRF protection provided via returned CSRF token
});

export async function POST(req: Request) {
  let platform: 'ios' | 'android' | 'desktop' = 'ios';

  try {
    const body = await req.json();
    const validation = oauthExchangeSchema.safeParse(body);

    if (!validation.success) {
      loggers.auth.warn('Invalid mobile OAuth request', { errors: validation.error.flatten().fieldErrors });
      return Response.json(
        { errors: validation.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const {
      idToken,
      deviceId,
      platform: requestPlatform,
      deviceName,
      appVersion,
      deviceToken: providedDeviceToken,
    } = validation.data;
    platform = requestPlatform;

    // Rate limiting by IP address
    const clientIP = getClientIP(req);

    const ipRateLimit = await checkDistributedRateLimit(
      `oauth:exchange:ip:${clientIP}`,
      DISTRIBUTED_RATE_LIMITS.LOGIN
    );
    if (!ipRateLimit.allowed) {
      return Response.json(
        {
          error: 'Too many authentication attempts. Please try again later.',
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

    // Additional rate limiting specifically for OAuth token verification
    // Prevents resource exhaustion from invalid token spam
    const oauthRateLimit = await checkDistributedRateLimit(
      `oauth:exchange:verify:${clientIP}`,
      DISTRIBUTED_RATE_LIMITS.OAUTH_VERIFY
    );

    if (!oauthRateLimit.allowed) {
      loggers.auth.warn('OAuth verification rate limit exceeded', { clientIP });
      trackAuthEvent(undefined, 'failed_oauth', {
        reason: 'rate_limit_verification',
        ip: clientIP,
        platform,
      });
      return Response.json(
        {
          error: 'Too many OAuth verification attempts. Please try again later.',
          retryAfter: oauthRateLimit.retryAfter,
        },
        {
          status: 429,
          headers: {
            'Retry-After': String(oauthRateLimit.retryAfter || 300),
            'X-RateLimit-Limit': String(DISTRIBUTED_RATE_LIMITS.OAUTH_VERIFY.maxAttempts),
            'X-RateLimit-Remaining': '0',
          },
        }
      );
    }

    // Verify the ID token with Google
    loggers.auth.info('Verifying Google ID token for mobile OAuth');
    const verificationResult = await verifyOAuthIdToken(
      OAuthProvider.GOOGLE,
      idToken
    );

    if (!verificationResult.success || !verificationResult.userInfo) {
      loggers.auth.warn('Google ID token verification failed', {
        error: verificationResult.error,
      });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.3,
        details: { reason: 'mobile_google_verify_failed' },
      });

      // Track failed OAuth attempt
      trackAuthEvent(undefined, 'failed_oauth', {
        provider: 'google',
        reason: verificationResult.error,
        ip: clientIP,
        platform,
      });

      return Response.json(
        { error: verificationResult.error || 'Invalid ID token' },
        { status: 401 }
      );
    }

    const { userInfo } = verificationResult;
    loggers.auth.info('Google ID token verified', {
      email: maskEmail(userInfo.email),
      provider: userInfo.provider,
    });

    // Observability only (no behaviour change): which client actually requested
    // this token, by azp category. Never logs the token, id or email. Lets us
    // confirm from live traffic which azp real native sign-ins carry (and
    // whether anything still reaches this legacy endpoint) before any rule.
    loggers.auth.info('oauth.google.native.azp', {
      endpoint: 'mobile-oauth-google-exchange',
      platform,
      azpCategory: classifyGoogleAzp(verificationResult.authorizedParty),
    });

    // Rate limiting by email
    const emailRateLimit = await checkDistributedRateLimit(
      `oauth:exchange:email:${userInfo.email.toLowerCase()}`,
      DISTRIBUTED_RATE_LIMITS.LOGIN
    );
    if (!emailRateLimit.allowed) {
      return Response.json(
        {
          error: 'Too many authentication attempts for this email. Please try again later.',
          retryAfter: emailRateLimit.retryAfter,
        },
        {
          status: 429,
          headers: {
            'Retry-After': String(emailRateLimit.retryAfter || 900),
            'X-RateLimit-Limit': String(DISTRIBUTED_RATE_LIMITS.LOGIN.maxAttempts),
            'X-RateLimit-Remaining': '0',
          },
        }
      );
    }

    // Create or link user account
    loggers.auth.info('Creating or linking OAuth user', {
      email: maskEmail(userInfo.email),
      provider: userInfo.provider,
    });

    const googlePictureUrl = userInfo.picture;
    const linkResult = await createOrLinkOAuthUser({
      ...userInfo,
      picture: undefined,
    });

    // SECURITY (M5): refuse sign-in when an unverified provider email collides
    // with an existing account (the helper never links it).
    if (linkResult.status === 'rejected') {
      loggers.auth.warn('Blocked OAuth account link via mobile exchange: unverified email conflict', {
        email: maskEmail(userInfo.email),
        provider: userInfo.provider,
      });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.8,
        details: { reason: 'mobile_oauth_unverified_email_link_blocked' },
      });
      return Response.json(
        { error: 'Unable to sign in with this account. Please use your original sign-in method.' },
        { status: 403 }
      );
    }

    let user = linkResult.user;

    const resolvedImage = await resolveGoogleAvatarImage({
      userId: user.id,
      pictureUrl: googlePictureUrl,
      existingImage: user.image,
    });

    if (resolvedImage !== (user.image ?? null)) {
      await authRepository.updateUser(user.id, { image: resolvedImage });
      user = { ...user, image: resolvedImage };
    }

    loggers.auth.info('OAuth user created/linked', {
      userId: user.id,
      email: maskEmail(user.email),
      provider: user.provider,
    });

    // SEC-1: a new account on an org's verified email domain joins it (seat permitting). Never throws.
    await autoJoinVerifiedDomainAfterSignIn(user.id);

    // Provision the user's Home drive (idempotent). Non-fatal: a failure is
    // retried lazily on the next login through any auth path.
    await provisionHomeDriveIfNeeded(user.id).catch((error) => {
      loggers.auth.error('Failed to provision Home drive', error as Error, {
        userId: user.id,
        provider: 'google-mobile-exchange',
      });
    });

    // Create session token (opaque, stored in DB)
    // D-OW-45: the ceremony this route just verified, recorded on every credential it mints.
    const authentication = ceremonyAuthentication({ method: 'google' }, Date.now());
    const sessionToken = await sessionService.createSession({
      authentication,
      userId: user.id,
      type: 'user',
      scopes: ['*'],
      expiresInMs: 90 * 24 * 60 * 60 * 1000, // 90 days for mobile
      deviceId,
      createdByService: 'mobile-oauth-google',
      createdByIp: clientIP,
    });

    // Get session claims for CSRF generation
    const sessionClaims = await sessionService.validateSession(sessionToken);
    if (!sessionClaims) {
      loggers.auth.error('Failed to validate newly created session');
      return Response.json(
        { error: 'Failed to generate session' },
        { status: 500 }
      );
    }

    // Create or validate device token for the mobile device
    const { deviceToken: deviceTokenValue } = await validateOrCreateDeviceToken({
      authentication,
      providedDeviceToken,
      userId: user.id,
      deviceId,
      platform,
      tokenVersion: user.tokenVersion,
      deviceName: deviceName || undefined,
      userAgent: req.headers.get('user-agent') || undefined,
      ipAddress: clientIP,
    });

    // Reset rate limits on successful authentication (graceful - failures don't affect successful auth)
    const resetResults = await Promise.allSettled([
      resetDistributedRateLimit(`oauth:exchange:ip:${clientIP}`),
      resetDistributedRateLimit(`oauth:exchange:verify:${clientIP}`),
      resetDistributedRateLimit(`oauth:exchange:email:${userInfo.email.toLowerCase()}`),
    ]);

    // Log any reset failures for observability
    const failures = resetResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failures.length > 0) {
      loggers.auth.warn('Rate limit reset failed after successful OAuth', {
        failureCount: failures.length,
        reasons: failures.map(f => f.reason?.message || String(f.reason)),
      });
    }

    // Track successful OAuth login
    trackAuthEvent(user.id, 'login', {
      email: maskEmail(user.email),
      ip: clientIP,
      provider: 'google',
      userAgent: req.headers.get('user-agent'),
      platform,
      appVersion,
    });

    // Generate CSRF token using session ID
    const csrfToken = generateCSRFToken(sessionClaims.sessionId);
    auditRequest(req, {
      eventType: 'auth.login.success',
      userId: user.id,
      sessionId: sessionClaims.sessionId,
      details: { method: 'Google OAuth Mobile' },
    });

    // Return tokens in JSON response for mobile client
    // Note: No refreshToken - mobile uses device tokens for refresh
    const response: MobileOAuthResponse = {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        picture: user.image,
        provider: user.provider,
        role: user.role,
        emailVerified: user.emailVerified,
      },
      sessionToken,
      csrfToken,
      deviceToken: deviceTokenValue,
    };

    loggers.auth.info('Mobile OAuth successful', {
      userId: user.id,
      provider: 'google',
    });

    const headers = new Headers();
    // Desktop needs a session cookie so Next.js middleware allows page route requests
    if (platform === 'desktop') {
      headers.append('Set-Cookie', createSessionCookie(sessionToken));
    }

    return Response.json(response, { status: 200, headers });
  } catch (error) {
    loggers.auth.error('Mobile Google OAuth error', error as Error);
    auditRequest(req, {
      eventType: 'auth.login.failure',
      riskScore: 0.3,
      details: { reason: 'mobile_google_exchange_error' },
    });

    // Track failed OAuth attempt
    trackAuthEvent(undefined, 'failed_oauth', {
      provider: 'google',
      error: error instanceof Error ? error.message : 'Unknown error',
      platform,
    });

    return Response.json(
      { error: 'An unexpected error occurred during authentication.' },
      { status: 500 }
    );
  }
}
