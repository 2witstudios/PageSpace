import { OAuth2Client } from 'google-auth-library';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { SESSION_DURATION_MS } from '@pagespace/lib/auth/constants';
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
import { resolveGoogleAvatarImage } from '@/lib/auth/google-avatar';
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
import { classifyGoogleAzp } from '@/lib/auth/google-azp';

const client = new OAuth2Client();

const nativeAuthSchema = z.object({
  idToken: z.string().min(1, 'ID token is required'),
  platform: z.enum(['ios', 'android']),
  deviceId: z.string().min(1, 'Device ID is required'),
  deviceName: z.string().optional(),
  inviteToken: z.string().min(1).max(INVITE_TOKEN_MAX_LENGTH).optional(),
  returnUrl: z.string().max(2048).optional(),
});

/**
 * The Google OAuth clients a token from `platform` may name as its audience.
 *
 * `null` means this deployment has not configured what that platform needs, and
 * the caller answers 500.
 *
 * The Android SDK has no client id of its own: `native-google-auth.ts`
 * initializes it with the **web** client id (`webClientId`, the plugin's
 * required Android field) and the ID token it returns carries the web client as
 * its audience. So the iOS client id is not merely unnecessary for Android — it
 * is meaningless there. Requiring it unconditionally, as this route used to,
 * made native Google sign-in return 500 on any deployment that configured
 * Android but never registered an iOS OAuth client. Nothing reached that state
 * before, because no client could send `platform: 'android'` at all.
 *
 * iOS is deliberately unchanged: it has always accepted a token minted for
 * either client, and narrowing that here would be an unrelated behaviour change
 * to a shipping platform.
 */
function acceptedAudiences(platform: 'ios' | 'android'): string[] | null {
  const webClientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  if (!webClientId) return null;

  if (platform === 'ios') {
    const iosClientId = process.env.GOOGLE_OAUTH_IOS_CLIENT_ID;
    return iosClientId ? [webClientId, iosClientId] : null;
  }

  return [webClientId];
}

/**
 * Native Google Sign-In endpoint for iOS/Android apps.
 * Receives a Google ID token from the native SDK and creates a session.
 */
export async function POST(req: Request) {
  const clientIP = getClientIP(req);

  try {
    // Rate limiting
    const ipRateLimit = await checkDistributedRateLimit(
      `oauth:native:ip:${clientIP}`,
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

    const { idToken, platform, deviceId, deviceName, inviteToken, returnUrl: rawReturnUrl } = validation.data;
    const returnUrl = rawReturnUrl && isSafeReturnUrl(rawReturnUrl) ? rawReturnUrl : undefined;

    // Which OAuth clients a token from this platform may be issued to, or null
    // when this deployment has not configured what the platform needs.
    const audience = acceptedAudiences(platform);
    if (!audience) {
      loggers.auth.error('Missing Google OAuth client IDs', {
        platform,
        hasWebClientId: !!process.env.GOOGLE_OAUTH_CLIENT_ID,
        hasIosClientId: !!process.env.GOOGLE_OAUTH_IOS_CLIENT_ID,
      });
      return Response.json({ error: 'Google sign-in not configured' }, { status: 500 });
    }

    // Verify the ID token with Google
    const ticket = await client.verifyIdToken({ idToken, audience });

    const payload = ticket.getPayload();
    if (!payload?.email) {
      loggers.auth.warn('Invalid Google ID token - missing email', { platform });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.3,
        details: { reason: 'google_native_invalid_token' },
      });
      return Response.json({ error: 'Invalid token' }, { status: 401 });
    }

    const { sub: googleId, email, name, picture, email_verified } = payload;

    // Observability only (no behaviour change): which client actually requested
    // this token, by azp category. Never logs the token, id or email. Lets us
    // confirm from live traffic which azp real native sign-ins carry before any
    // rule keys on it.
    loggers.auth.info('oauth.google.native.azp', {
      endpoint: 'google-native',
      platform,
      azpCategory: classifyGoogleAzp(payload.azp),
    });

    // Resolve the account match through the shared, security-critical decision.
    // SECURITY (M5): match an EXISTING account by raw email only when Google
    // asserts `email_verified === true`; the subject id may always match.
    const { decision: matchDecision, user: matchedUser, emailMatch } = await resolveOAuthAccount({
      provider: 'google',
      providerId: googleId!,
      email,
      emailVerified: email_verified === true,
    });

    if (matchDecision === 'reject') {
      loggers.auth.warn('Blocked OAuth account link: unverified email matches existing account', {
        email: maskEmail(email),
        provider: 'google-native',
        platform,
      });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.8,
        userId: emailMatch?.id,
        details: { reason: 'google_native_unverified_email_link_blocked' },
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
      const resolvedImage = await resolveGoogleAvatarImage({
        userId: user.id,
        pictureUrl: picture,
        existingImage: user.image,
      });

      // Update existing user if needed
      if (
        !user.googleId ||
        !user.name ||
        user.image !== resolvedImage ||
        (email_verified && !user.emailVerified)
      ) {
        loggers.auth.info('Updating existing user via native Google OAuth', { email: maskEmail(email), platform });
        await authRepository.updateUser(user.id, {
          googleId: googleId || user.googleId,
          provider: user.provider === 'email' ? 'google' : user.provider,
          name: user.name || name || email.split('@')[0],
          image: resolvedImage,
          emailVerified: email_verified ? new Date() : user.emailVerified,
        });

        user = await authRepository.findUserById(user.id) || user;
      }
    } else {
      isNewUser = true;
      loggers.auth.info('Creating new user via native Google OAuth', { email: maskEmail(email), platform });
      user = await authRepository.createUser({
        id: createId(),
        name: name || email.split('@')[0],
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

      loggers.auth.info('New user created via native Google OAuth', { userId: user.id, platform });
    }

    // SEC-1: a new account on an org's verified email domain joins it (seat permitting). Never throws.
    await autoJoinVerifiedDomainAfterSignIn(user.id);

    await provisionHomeDriveIfNeeded(user.id).catch((error) => {
      loggers.auth.error('Failed to provision Home drive', error as Error, {
        userId: user.id,
        provider: 'google-native',
      });
    });

    // SESSION FIXATION PREVENTION: Revoke prior sessions before creating a new
    // one, scoped to THIS device (deviceId is required by the schema) so a native
    // login no longer nukes the user's other devices. Admin-console sessions are
    // scoped separately and left intact.
    await revokeSessionsForLogin(user.id, deviceId, 'new_login', 'Google native');

    // Create session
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
    await resetDistributedRateLimit(`oauth:native:ip:${clientIP}`).catch(err => {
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
      details: { method: `Google OAuth Native (${platform})` },
    });
    trackAuthEvent(user.id, 'login', {
      email: maskEmail(email),
      ip: clientIP,
      provider: 'google-native',
      platform,
      userAgent: req.headers.get('user-agent'),
    });

    loggers.auth.info('Native Google OAuth login successful', {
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

    return new Response(JSON.stringify({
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
    }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': headers.get('Set-Cookie') || '',
      },
    });
  } catch (error) {
    loggers.auth.error('Native Google auth error', error as Error, { clientIP });
    auditRequest(req, {
      eventType: 'auth.login.failure',
      riskScore: 0.3,
      details: { reason: 'google_native_error' },
    });

    // Check if it's a Google token verification error
    if (error instanceof Error && error.message.includes('Token used too late')) {
      return Response.json({ error: 'Token expired. Please try again.' }, { status: 401 });
    }

    return Response.json({ error: 'Authentication failed' }, { status: 500 });
  }
}
