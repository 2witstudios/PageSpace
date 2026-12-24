import { z } from 'zod/v4';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { SESSION_DURATION_MS } from '@pagespace/lib/auth/constants';
import { revokeSessionsForLogin, createDeviceToken } from '@/lib/auth';
import {
  checkDistributedRateLimit,
  resetDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
} from '@pagespace/lib/security/distributed-rate-limit';
import { createId } from '@paralleldrive/cuid2';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { maskEmail } from '@pagespace/lib/audit/mask-email';
import { trackAuthEvent } from '@pagespace/lib/monitoring/activity-tracker';
import { OAuth2Client } from 'google-auth-library';
import { NextResponse } from 'next/server';
import { provisionHomeDriveIfNeeded, type ProvisionHomeDriveResult } from '@pagespace/lib/onboarding/home-drive';
import { getClientIP } from '@/lib/auth';
import { appendSessionCookie } from '@/lib/auth/cookie-config';
import { resolveGoogleAvatarImage } from '@/lib/auth/google-avatar';
import { authRepository } from '@/lib/repositories/auth-repository';
import { resolveOAuthAccount } from '@/lib/auth/oauth-account-resolver';
import { withInviteError } from '@/lib/auth/invite-error';
import { INVITE_TOKEN_MAX_LENGTH } from '@/lib/auth/oauth-state';
import {
  consumeAllInvitesForEmail,
  consumeAnyInviteIfPresent,
} from '@/lib/auth/native-invite-acceptance';
import { autoJoinVerifiedDomainAfterSignIn } from '@/lib/orgs/domain-auto-join';
import { ceremonyAuthentication } from '@pagespace/lib/auth/authentication-evidence';
import { consumeOidcNonceIfValid } from '@/lib/auth/oauth-login-nonce';

const oneTapSchema = z.object({
  credential: z.string().min(1, 'Credential is required'),
  platform: z.enum(['web', 'desktop']).optional().default('web'),
  deviceId: z.string().optional(),
  deviceName: z.string().optional(),
  inviteToken: z.string().min(1).max(INVITE_TOKEN_MAX_LENGTH).optional(),
});

const client = new OAuth2Client(process.env.GOOGLE_OAUTH_CLIENT_ID);

export async function POST(req: Request) {
  // Hoisted so every exit — including the outer catch — carries any Set-Cookie
  // written while handling the request (notably the One Tap nonce consume, which
  // re-sets or clears the binding cookie). A fresh response would drop it.
  const headers = new Headers();
  try {
    // Validate required OAuth environment variables
    if (!process.env.GOOGLE_OAUTH_CLIENT_ID) {
      loggers.auth.error('Missing GOOGLE_OAUTH_CLIENT_ID for One Tap');
      return NextResponse.json(
        { error: 'Google sign-in not configured' },
        { status: 500 }
      );
    }

    const body = await req.json();
    const validation = oneTapSchema.safeParse(body);

    if (!validation.success) {
      loggers.auth.warn('Invalid One Tap request', { errors: validation.error.flatten().fieldErrors });
      return NextResponse.json(
        { error: 'Invalid request', details: validation.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { credential, platform, deviceId, deviceName, inviteToken } = validation.data;

    // Rate limiting by IP address
    const clientIP = getClientIP(req);

    const ipRateLimit = await checkDistributedRateLimit(
      `oauth:onetap:ip:${clientIP}`,
      DISTRIBUTED_RATE_LIMITS.LOGIN
    );
    if (!ipRateLimit.allowed) {
      return NextResponse.json(
        {
          error: 'Too many sign-in attempts. Please try again later.',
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

    // Verify the Google ID token
    let payload;
    try {
      const ticket = await client.verifyIdToken({
        idToken: credential,
        audience: process.env.GOOGLE_OAUTH_CLIENT_ID,
      });
      payload = ticket.getPayload();
    } catch (verifyError) {
      loggers.auth.warn('Google ID token verification failed', {
        error: verifyError instanceof Error ? verifyError.message : String(verifyError),
      });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.3,
        details: { reason: 'google_one_tap_verify_failed' },
      });
      return NextResponse.json(
        { error: 'Invalid Google credential. Please try again.' },
        { status: 401 }
      );
    }

    if (!payload) {
      loggers.auth.error('Empty payload from Google ID token');
      return NextResponse.json(
        { error: 'Invalid Google credential' },
        { status: 401 }
      );
    }

    const { sub: googleId, email, name, picture, email_verified } = payload;

    if (!email) {
      loggers.auth.error('Missing email in Google credential');
      return NextResponse.json(
        { error: 'Email is required for sign-in' },
        { status: 400 }
      );
    }

    // One Tap binding: the credential must carry the OIDC nonce issued for this
    // browser by /api/auth/google/one-tap/nonce, and the browser must still hold
    // the matching login nonce. Required for EVERY platform and consumed before
    // any account work — `platform` is client-supplied, so a per-platform
    // exemption would let a caller skip the check and still mint a session. (The
    // One Tap UI runs on the web only; nothing else in the repo calls this route.)
    if (!consumeOidcNonceIfValid({ req, headers, provider: 'google-one-tap', oidcNonce: payload.nonce })) {
      loggers.auth.warn('Google One Tap credential not bound to this browser', { platform });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.5,
        details: { reason: 'google_one_tap_nonce_mismatch' },
      });
      return NextResponse.json(
        { error: 'Your sign-in session has expired. Please try again.' },
        { status: 401, headers }
      );
    }

    // Create fallback name if Google doesn't provide one
    const userName = name || email.split('@')[0] || 'User';

    // Resolve the account match through the shared, security-critical decision.
    // SECURITY (M5): the Google subject id (`googleId`) is the strong identity and
    // may always match; an EXISTING account may only be matched by raw email when
    // Google asserts `email_verified === true`. An unverified email that collides
    // with a magic-link / passkey account is refused — never linked.
    const { decision: matchDecision, user: matchedUser, emailMatch } = await resolveOAuthAccount({
      provider: 'google',
      providerId: googleId!,
      email,
      emailVerified: email_verified === true,
    });

    if (matchDecision === 'reject') {
      loggers.auth.warn('Blocked OAuth account link: unverified email matches existing account', {
        email: maskEmail(email),
        provider: 'google-one-tap',
      });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.8,
        userId: emailMatch?.id,
        details: { reason: 'google_one_tap_unverified_email_link_blocked' },
      });
      return NextResponse.json(
        { error: 'Unable to sign in with this account. Please use your original sign-in method.' },
        { status: 403, headers }
      );
    }

    let user = matchedUser;

    let isNewUser = false;

    if (user) {
      const resolvedImage = await resolveGoogleAvatarImage({
        userId: user.id,
        pictureUrl: picture,
        existingImage: user.image,
      });

      // Update existing user with Google ID if not set, or update other profile info
      if (
        !user.googleId ||
        !user.name ||
        user.image !== resolvedImage ||
        (email_verified && !user.emailVerified)
      ) {
        loggers.auth.info('Updating existing user via Google One Tap', { email: maskEmail(email) });
        await authRepository.updateUser(user.id, {
          googleId: googleId || user.googleId,
          provider: user.provider === 'email' ? 'google' : user.provider,
          name: user.name || userName,
          image: resolvedImage,
          emailVerified: email_verified ? new Date() : user.emailVerified,
        });

        // Refetch the user to get updated data
        user = await authRepository.findUserById(user.id) || user;
        loggers.auth.info('User updated via Google One Tap', {
          userId: user.id,
        });
      }
    } else {
      // Create new user
      isNewUser = true;
      loggers.auth.info('Creating new user via Google One Tap', { email: maskEmail(email) });
      user = await authRepository.createUser({
        id: createId(),
        name: userName,
        email,
        emailVerified: email_verified ? new Date() : null,
        image: null,
        googleId,
        provider: 'google',
        tokenVersion: 0,
        role: 'user',
        storageUsedBytes: 0,
        subscriptionTier: 'free',
      });

      const resolvedImage = await resolveGoogleAvatarImage({
        userId: user.id,
        pictureUrl: picture,
        existingImage: user.image,
      });

      if (resolvedImage !== (user.image ?? null)) {
        await authRepository.updateUser(user.id, { image: resolvedImage });
        user = { ...user, image: resolvedImage };
      }

      loggers.auth.info('New user created via Google One Tap', {
        userId: user.id,
      });
    }

    // SEC-1: a new account on an org's verified email domain joins it (seat permitting). Never throws.
    await autoJoinVerifiedDomainAfterSignIn(user.id);

    // Provision the Home drive (idempotent) for new or existing users
    let provisionedDrive: ProvisionHomeDriveResult | null = null;
    try {
      provisionedDrive = await provisionHomeDriveIfNeeded(user.id);
    } catch (error) {
      loggers.auth.error('Failed to provision Home drive', error as Error, {
        userId: user.id,
        provider: 'google-one-tap',
      });
    }

    let redirectTo = provisionedDrive?.created ? `/d/${provisionedDrive.driveId}` : '/d';

    await revokeSessionsForLogin(user.id, deviceId, 'new_login', 'Google One Tap');

    // Create new session
    // D-OW-45: the ceremony this route just verified, recorded on every credential it mints.
    const authentication = ceremonyAuthentication({ method: 'google' }, Date.now());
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
      loggers.auth.error('Failed to validate newly created session', { userId: user.id });
      return NextResponse.json({ error: 'Session creation failed' }, { status: 500, headers });
    }

    const csrfToken = generateCSRFToken(sessionClaims.sessionId);

    // Reset rate limits on successful login.
    try {
      await resetDistributedRateLimit(`oauth:onetap:ip:${clientIP}`);
    } catch (error) {
      loggers.auth.warn('Rate limit reset failed after successful One Tap', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Track login event — use the shared maskEmail utility so 1-char local
    // parts and unusual addresses cannot leak through (the regex form would
    // emit the raw email when the pattern did not match).
    trackAuthEvent(user.id, isNewUser ? 'signup' : 'login', {
      email: maskEmail(email),
      ip: clientIP,
      provider: 'google-one-tap',
      userAgent: req.headers.get('user-agent'),
    });

    auditRequest(req, {
      eventType: 'auth.login.success',
      userId: user.id,
      sessionId: sessionClaims.sessionId,
      details: { method: 'Google One Tap' },
    });

    let deviceTokenValue: string | undefined;
    if (deviceId) {
      try {
        deviceTokenValue = await createDeviceToken({
          authentication,
          userId: user.id, deviceId, tokenVersion: user.tokenVersion,
          platform: platform || 'web',
          deviceName: deviceName || req.headers.get('user-agent') || (platform === 'desktop' ? 'Desktop App' : 'Web Browser'),
          userAgent: req.headers.get('user-agent') || undefined,
          ipAddress: clientIP !== 'unknown' ? clientIP : undefined,
        });
      } catch (error) {
        loggers.auth.warn('Failed to create device token', {
          userId: user.id, error: error instanceof Error ? error.message : String(error),
        });
      }
    }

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

    const { invitedDriveId, invitedPageId, inviteError, kind: inviteKind } = inviteResult;
    if (inviteResult.orgLandingPath) {
      // ORG-3: the org hub once joined; the invite page (which says why) when refused.
      redirectTo = inviteResult.orgLandingPath;
    } else if (inviteKind === 'page' && invitedDriveId && invitedPageId) {
      redirectTo = `/d/${invitedDriveId}/files/${invitedPageId}?invited=1`;
    } else if (inviteKind === 'connection') {
      redirectTo = `/account/connections?connection_requested=1`;
    } else if (invitedDriveId) {
      redirectTo = `/d/${invitedDriveId}?invited=1`;
    } else {
      redirectTo = withInviteError(redirectTo, inviteError);
    }

    appendSessionCookie(headers, sessionToken);

    return NextResponse.json(
      {
        success: true,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          emailVerified: user.emailVerified,
        },
        csrfToken,
        ...(platform === 'desktop' && { sessionToken }),
        ...(deviceTokenValue && { deviceToken: deviceTokenValue }),
        redirectTo,
        isNewUser,
        // Surface every kind-specific id the dispatcher returned so native
        // (One Tap on iOS/Desktop) clients have the same routing inputs as
        // the response-driven redirectTo.
        invitedKind: inviteKind,
        invitedDriveId,
        invitedPageId,
        invitedConnectionId: inviteResult.connectionId,
        ...(inviteError && { inviteError }),
      },
      { headers }
    );
  } catch (error) {
    loggers.auth.error('Google One Tap error', error as Error);
    auditRequest(req, {
      eventType: 'auth.login.failure',
      riskScore: 0.3,
      details: { reason: 'google_one_tap_error' },
    });
    return NextResponse.json(
      { error: 'An unexpected error occurred. Please try again.' },
      { status: 500, headers }
    );
  }
}
