import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { SESSION_DURATION_MS } from '@pagespace/lib/auth/constants';
import { verifyAppleIdToken } from '@pagespace/lib/auth/oauth-utils';
import { captureAppleRefreshToken } from '@pagespace/lib/auth/apple/capture-apple-refresh-token';
import { createId } from '@paralleldrive/cuid2';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { validateOrCreateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';
import { maskEmail } from '@pagespace/lib/audit/mask-email';
import { trackAuthEvent } from '@pagespace/lib/monitoring/activity-tracker';
import { z } from 'zod/v4';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { getClientIP, isSafeReturnUrl, revokeSessionsForLogin } from '@/lib/auth';
import { appendSessionCookie } from '@/lib/auth/cookie-config';
import {
  checkDistributedRateLimit,
  resetDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
} from '@pagespace/lib/security/distributed-rate-limit';
import { authRepository } from '@/lib/repositories/auth-repository';
import { resolveOAuthAccount } from '@/lib/auth/oauth-account-resolver';
import { INVITE_TOKEN_MAX_LENGTH } from '@/lib/auth/oauth-state';
import {
  consumeAllInvitesForEmail,
  consumeAnyInviteIfPresent,
} from '@/lib/auth/native-invite-acceptance';
import { autoJoinVerifiedDomainAfterSignIn } from '@/lib/orgs/domain-auto-join';
import { ceremonyAuthentication } from '@pagespace/lib/auth/authentication-evidence';

const nativeAuthSchema = z.object({
  idToken: z.string().min(1, 'ID token is required'),
  // Apple's one-time authorization code (TN3194), exchanged server-side for a
  // revocable refresh token. Optional: older clients send only the id token.
  authorizationCode: z.string().min(1).max(2048).optional(),
  platform: z.enum(['ios', 'android']),
  deviceId: z.string().min(1, 'Device ID is required'),
  deviceName: z.string().optional(),
  // Apple provides the user's name only on first sign-in (from auth response, not token)
  // The client must pass it if available
  givenName: z.string().optional(),
  familyName: z.string().optional(),
  inviteToken: z.string().min(1).max(INVITE_TOKEN_MAX_LENGTH).optional(),
  returnUrl: z.string().max(2048).optional(),
});

/**
 * Native Apple Sign-In endpoint for iOS/Android apps.
 * Receives an Apple ID token from the native SDK and creates a session.
 */
export async function POST(req: Request) {
  const clientIP = getClientIP(req);

  try {
    // Rate limiting
    const ipRateLimit = await checkDistributedRateLimit(
      `oauth:apple:native:ip:${clientIP}`,
      DISTRIBUTED_RATE_LIMITS.LOGIN
    );
    if (!ipRateLimit.allowed) {
      return Response.json(
        {
          error: 'Too many login attempts. Please try again later.',
          retryAfter: ipRateLimit.retryAfter,
        },
        {
          status: 429,
          headers: {
            'Retry-After': String(ipRateLimit.retryAfter || 900),
          },
        }
      );
    }

    const body = await req.json();
    const validation = nativeAuthSchema.safeParse(body);

    if (!validation.success) {
      return Response.json(
        { error: 'Invalid request', details: validation.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { idToken, authorizationCode, platform, deviceId, deviceName, givenName, familyName, inviteToken, returnUrl: rawReturnUrl } = validation.data;
    const returnUrl = rawReturnUrl && isSafeReturnUrl(rawReturnUrl) ? rawReturnUrl : undefined;

    // Validate required environment variables
    const configuredAppleClientId = process.env.APPLE_CLIENT_ID;
    if (!configuredAppleClientId) {
      loggers.auth.error('Missing Apple client ID', {
        hasAppleClientId: !!process.env.APPLE_CLIENT_ID,
        hasAppleServiceId: !!process.env.APPLE_SERVICE_ID,
      });
      return Response.json({ error: 'Apple sign-in not configured' }, { status: 500 });
    }

    // Verify the ID token with Apple, pinned to the native app's own client id.
    // Native Sign in with Apple runs only on iOS (Android falls back to the web
    // flow), and the iOS SDK mints its token for APPLE_CLIENT_ID — so this route
    // accepts only that audience. The web Services id belongs to the web
    // callback alone; a token minted for one surface does not finish on the other.
    const verificationResult = await verifyAppleIdToken(idToken, { audiences: [configuredAppleClientId] });

    if (!verificationResult.success || !verificationResult.userInfo) {
      loggers.auth.warn('Invalid Apple ID token', {
        platform,
        error: verificationResult.error
      });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.3,
        details: { reason: 'apple_native_invalid_token' },
      });
      return Response.json({ error: verificationResult.error || 'Invalid token' }, { status: 401 });
    }

    const { providerId: appleId, email, emailVerified } = verificationResult.userInfo;

    // Construct user's name from given/family name if provided
    // Apple only sends the name on first authorization
    const name = [givenName, familyName].filter(Boolean).join(' ') || undefined;

    // Resolve the account match through the shared, security-critical decision.
    // SECURITY (M5): match an EXISTING account by raw email only when Apple
    // asserts the email is verified; the subject id (appleId) may always match.
    const { decision: matchDecision, user: matchedUser, emailMatch } = await resolveOAuthAccount({
      provider: 'apple',
      providerId: appleId,
      email,
      emailVerified: emailVerified === true,
    });

    if (matchDecision === 'reject') {
      loggers.auth.warn('Blocked OAuth account link: unverified email matches existing account', {
        email: maskEmail(email),
        provider: 'apple-native',
        platform,
      });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.8,
        userId: emailMatch?.id,
        details: { reason: 'apple_native_unverified_email_link_blocked' },
      });
      return Response.json(
        { error: 'Unable to sign in with this account. Please use your original sign-in method.' },
        { status: 403 }
      );
    }

    // Find or create user
    let user = matchedUser;

    let isNewUser = false;
    if (user) {
      // Update existing user if needed
      const needsUpdate = !user.appleId || (!user.name && name);
      if (needsUpdate) {
        loggers.auth.info('Updating existing user via native Apple OAuth', { email: maskEmail(email), platform });
        await authRepository.updateUser(user.id, {
          appleId: user.appleId || appleId,
          provider: user.provider === 'email' ? 'apple' : user.provider,
          name: user.name || name || email.split('@')[0],
          emailVerified: emailVerified ? new Date() : user.emailVerified,
        });

        user = await authRepository.findUserById(user.id) || user;
      }
    } else {
      isNewUser = true;
      loggers.auth.info('Creating new user via native Apple OAuth', { email: maskEmail(email), platform });
      user = await authRepository.createUser({
        id: createId(),
        name: name || email.split('@')[0],
        email,
        emailVerified: emailVerified ? new Date() : null,
        image: null, // Apple doesn't provide profile pictures
        appleId,
        provider: 'apple',
        tokenVersion: 0,
        role: 'user',
        storageUsedBytes: 0,
        subscriptionTier: 'free',
      });
      loggers.auth.info('New user created via native Apple OAuth', { userId: user.id, platform });
    }

    // SEC-1: a new account on an org's verified email domain joins it (seat permitting). Never throws.
    await autoJoinVerifiedDomainAfterSignIn(user.id);

    await provisionHomeDriveIfNeeded(user.id).catch((error) => {
      loggers.auth.error('Failed to provision Home drive', error as Error, {
        userId: user.id,
        provider: 'apple-native',
      });
    });

    // SESSION FIXATION PREVENTION: Revoke prior sessions before creating a new
    // one, scoped to THIS device (deviceId is required by the schema) so a native
    // login no longer nukes the user's other devices. Admin-console sessions are
    // scoped separately and left intact.
    await revokeSessionsForLogin(user.id, deviceId, 'new_login', 'Apple native');

    // Create session
    // D-OW-45: the ceremony this route just verified, recorded on every credential it mints.
    const authentication = ceremonyAuthentication({ method: 'apple' }, Date.now());
    const sessionToken = await sessionService.createSession({
      authentication,
      userId: user.id,
      type: 'user',
      scopes: ['*'],
      expiresInMs: SESSION_DURATION_MS,
      deviceId,
      createdByIp: clientIP !== 'unknown' ? clientIP : undefined,
    });

    // Validate session to get claims for CSRF
    const sessionClaims = await sessionService.validateSession(sessionToken);
    if (!sessionClaims) {
      loggers.auth.error('Failed to validate newly created session', { userId: user.id, platform });
      return Response.json({ error: 'Session creation failed' }, { status: 500 });
    }

    const csrfToken = generateCSRFToken(sessionClaims.sessionId);

    // Create device token
    const { deviceToken } = await validateOrCreateDeviceToken({
      authentication,
      providedDeviceToken: undefined,
      userId: user.id,
      deviceId,
      platform,
      tokenVersion: user.tokenVersion,
      deviceName: deviceName || `${platform === 'ios' ? 'iOS' : 'Android'} App`,
      userAgent: req.headers.get('user-agent') || undefined,
      ipAddress: clientIP !== 'unknown' ? clientIP : undefined,
    });

    // Reset rate limit on success
    await resetDistributedRateLimit(`oauth:apple:native:ip:${clientIP}`).catch(err => {
      loggers.auth.warn('Rate limit reset failed', {
        error: err instanceof Error ? err.message : String(err),
        ip: clientIP,
      });
    });

    // Log auth events
    auditRequest(req, {
      eventType: 'auth.login.success',
      userId: user.id,
      sessionId: sessionClaims.sessionId,
      details: { method: `Apple OAuth Native (${platform})` },
    });
    trackAuthEvent(user.id, 'login', {
      email: maskEmail(email),
      ip: clientIP,
      provider: 'apple-native',
      platform,
      userAgent: req.headers.get('user-agent'),
    });

    loggers.auth.info('Native Apple OAuth login successful', {
      userId: user.id,
      platform,
      isNewUser,
    });

    const inviteResult = await consumeAnyInviteIfPresent({
      request: req,
      inviteToken,
      user,
      isNewUser,
      email,
    });

    await consumeAllInvitesForEmail({
      request: req,
      email,
      user: { id: user.id, suspendedAt: user.suspendedAt },
      now: new Date(),
    });

    // Set session cookie so middleware recognizes the authenticated session
    const headers = new Headers();
    appendSessionCookie(headers, sessionToken);

    const response = Response.json({
      sessionToken,
      csrfToken,
      deviceToken,
      isNewUser,
      // Surface every kind-specific id the dispatcher returned so native
      // clients can route to the accepted surface (drive | page | connection).
      invitedKind: inviteResult.kind,
      invitedDriveId: inviteResult.invitedDriveId,
      invitedPageId: inviteResult.invitedPageId,
      invitedConnectionId: inviteResult.connectionId,
      ...(inviteResult.inviteError && { inviteError: inviteResult.inviteError }),
      // ORG-3: an org invitation lands on the org hub once joined, or back on its invite page when refused.
      ...((inviteResult.orgLandingPath ?? returnUrl) && { returnUrl: inviteResult.orgLandingPath ?? returnUrl }),
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
        emailVerified: user.emailVerified,
      },
    }, {
      status: 200,
      headers: {
        'Set-Cookie': headers.get('Set-Cookie') || '',
      },
    });

    // TN3194: keep a revocable refresh token so account deletion can revoke the
    // Apple authorization. Deliberately NOT awaited — sign-in latency must never
    // depend on Apple, and a failed exchange must never fail a sign-in.
    // iOS only: Android has no native Sign in with Apple — its code comes from
    // Apple's web flow and can only be exchanged with that flow's redirect_uri,
    // which this route does not have. Android users get the manual steps.
    const appleClientId = verificationResult.audience;
    if (platform === 'ios' && authorizationCode && appleClientId) {
      void captureAppleRefreshToken({
        userId: user.id,
        code: authorizationCode,
        clientId: appleClientId,
        expectedSub: appleId,
      }).catch((error: unknown) => {
        loggers.auth.warn('Apple refresh token capture threw', {
          userId: user.id,
          reason: error instanceof Error ? error.name : 'unknown_error',
        });
      });
    }

    return response;
  } catch (error) {
    loggers.auth.error('Native Apple auth error', error as Error, { clientIP });
    auditRequest(req, {
      eventType: 'auth.login.failure',
      riskScore: 0.3,
      details: { reason: 'apple_native_error' },
    });

    // Check if it's an Apple token verification error
    if (error instanceof Error && error.message.includes('expired')) {
      return Response.json({ error: 'Token expired. Please try again.' }, { status: 401 });
    }

    return Response.json({ error: 'Authentication failed' }, { status: 500 });
  }
}
