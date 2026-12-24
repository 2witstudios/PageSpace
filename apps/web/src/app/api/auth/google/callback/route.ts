import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { createExchangeCode } from '@pagespace/lib/auth/exchange-codes';
import { SESSION_DURATION_MS } from '@pagespace/lib/auth/constants';
import {
  checkDistributedRateLimit,
  resetDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
} from '@pagespace/lib/security/distributed-rate-limit';
import { createId } from '@paralleldrive/cuid2';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { validateOrCreateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';
import { maskEmail } from '@pagespace/lib/audit/mask-email';
import { revokeSessionsForLogin, createWebDeviceToken } from '@/lib/auth';
import { trackAuthEvent } from '@pagespace/lib/monitoring/activity-tracker';
import { OAuth2Client } from 'google-auth-library';
import { NextResponse } from 'next/server';
import { desktopDeepLink } from '@/lib/auth/desktop-shell';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { getClientIP, isSafeReturnUrl } from '@/lib/auth';
import { verifyOAuthState } from '@/lib/auth/oauth-state';
import { appendWebSessionIfNonceValid, hasValidLoginNonce, usesWebSessionNonce } from '@/lib/auth/oauth-login-nonce';
import { isDesktopShellRequest, openInBrowserResponse } from '@/lib/auth/browser-only-signin';
import { resolveGoogleAvatarImage } from '@/lib/auth/google-avatar';
import { consumePKCEVerifier } from '@pagespace/lib/auth/pkce';
import { authRepository } from '@/lib/repositories/auth-repository';
import { resolveOAuthAccount } from '@/lib/auth/oauth-account-resolver';
import { buildHandoffBridgeResponse } from '@/app/api/auth/_shared/handoffBridgeResponse';
import {
  consumeAllInvitesForEmail,
  consumeAnyInviteIfPresent,
} from '@/lib/auth/native-invite-acceptance';
import { autoJoinVerifiedDomainAfterSignIn } from '@/lib/orgs/domain-auto-join';
import { ceremonyAuthentication } from '@pagespace/lib/auth/authentication-evidence';
import { withInviteError } from '@/lib/auth/invite-error';

const client = new OAuth2Client(
  process.env.GOOGLE_OAUTH_CLIENT_ID,
  process.env.GOOGLE_OAUTH_CLIENT_SECRET,
  process.env.GOOGLE_OAUTH_REDIRECT_URI
);

/**
 * The sign-in page a web sign-in that didn't finish in its own browser lands on,
 * carrying the return path and invite from the state so the retry resumes the
 * same flow. returnUrl is re-validated here (states can be old or hand-made).
 */
function signinRetryUrl(
  baseUrl: string,
  state: { returnUrl?: string; inviteToken?: string },
): URL {
  const url = new URL('/auth/signin', baseUrl);
  url.searchParams.set('error', 'login_retry');
  if (state.returnUrl && isSafeReturnUrl(state.returnUrl)) {
    url.searchParams.set('next', state.returnUrl);
  }
  if (state.inviteToken) url.searchParams.set('invite', state.inviteToken);
  return url;
}

export async function GET(req: Request) {
  try {
    // Desktop sign-in completes in the system browser.
    if (isDesktopShellRequest(req)) {
      return openInBrowserResponse();
    }

    const { searchParams } = new URL(req.url);
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const configuredUrl = process.env.NEXTAUTH_URL || process.env.WEB_APP_URL;
    if (!configuredUrl && process.env.NODE_ENV === 'production') {
      loggers.auth.error('NEXTAUTH_URL or WEB_APP_URL must be set in production');
      return new Response('Server misconfiguration', { status: 500 });
    }
    const baseUrl = configuredUrl || new URL(req.url).origin;

    // Verify state HMAC upfront — this is the server-side security gate
    const stateResult = state ? verifyOAuthState(state) : null;
    const verifiedState = stateResult?.status === 'valid' ? stateResult.data : null;

    // Single rejection guard: code + HMAC-verified state required
    // `error` is never a branch condition — only read as a UX hint inside
    if (!code || !verifiedState) {
      const errorHint = searchParams.get('error');
      loggers.auth.warn('OAuth callback rejected', {
        hasCode: !!code,
        hasState: !!state,
        stateStatus: stateResult?.status ?? 'missing',
        errorHint: errorHint ? String(errorHint).slice(0, 100) : 'none',
      });
      const errorType = errorHint === 'access_denied' ? 'access_denied' : 'oauth_error';
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.1,
        details: { reason: 'google_oauth_rejected' },
      });

      if (verifiedState?.platform === 'desktop') {
        return NextResponse.redirect(
          `${desktopDeepLink(verifiedState?.shell, 'auth-error')}?error=${errorType}`,
        );
      }
      return NextResponse.redirect(new URL(`/auth/signin?error=${encodeURIComponent(errorType)}`, baseUrl));
    }

    // Past this point: code present + HMAC-verified state
    const authCode = code;
    let returnUrl = isSafeReturnUrl(verifiedState.returnUrl)
      ? (verifiedState.returnUrl || '/d')
      : '/d';
    const platform = verifiedState.platform || 'web';
    const deviceId = verifiedState.deviceId;
    const deviceName = verifiedState.deviceName;

    // A web sign-in sets a session only when it finishes in the browser it
    // started in (the state's nonce matches the browser's cookie). Check that
    // here, before the account work, so a sign-in that won't finish does none of
    // it. Desktop/iOS carry no nonce and are exempt; everything else (web,
    // android) reaches the web-session branch below and is checked.
    if (
      usesWebSessionNonce(platform) &&
      !hasValidLoginNonce({ req, provider: 'google', stateNonce: verifiedState.nonce })
    ) {
      loggers.auth.warn('Web sign-in did not finish in the browser it started in', { provider: 'google' });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.1,
        details: { reason: 'login_retry', provider: 'google' },
      });
      return NextResponse.redirect(signinRetryUrl(baseUrl, verifiedState));
    }

    const clientIP = getClientIP(req);

    const ipRateLimit = await checkDistributedRateLimit(
      `oauth:callback:ip:${clientIP}`,
      DISTRIBUTED_RATE_LIMITS.LOGIN
    );
    if (!ipRateLimit.allowed) {
      return NextResponse.redirect(new URL('/auth/signin?error=rate_limit', baseUrl));
    }

    // Input validation: bound length and reject unexpected characters
    if (authCode.length > 512 || !/^[a-zA-Z0-9/_\-\.]+$/.test(authCode)) {
      loggers.auth.warn('Invalid authorization code format', { codeLength: authCode.length });
      return NextResponse.redirect(new URL('/auth/signin?error=invalid_request', baseUrl));
    }

    // Retrieve PKCE code_verifier (stored during signin, keyed by state)
    // state is guaranteed non-null past the rejection guard
    const codeVerifier = await consumePKCEVerifier(state!);

    const { tokens } = await client.getToken({
      code: authCode,
      ...(codeVerifier && { codeVerifier }),
    });

    if (!tokens.id_token) {
      loggers.auth.error('No ID token received from Google');
      return NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl));
    }

    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token,
      audience: process.env.GOOGLE_OAUTH_CLIENT_ID,
    });

    const payload = ticket.getPayload();
    if (!payload) {
      loggers.auth.error('Invalid Google ID token payload');
      return NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl));
    }

    const { sub: googleId, email, name, picture, email_verified } = payload;

    if (!email) {
      loggers.auth.error('Missing required email from Google');
      return NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl));
    }

    const userName = name || email.split('@')[0] || 'User';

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
        provider: 'google',
      });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.8,
        userId: emailMatch?.id,
        details: { reason: 'google_oauth_unverified_email_link_blocked' },
      });
      if (verifiedState.platform === 'desktop') {
        return NextResponse.redirect(
          `${desktopDeepLink(verifiedState.shell, 'auth-error')}?error=oauth_error`,
        );
      }
      return NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl));
    }

    let user = matchedUser;
    const wasNewUser = !user;

    if (user) {
      const resolvedImage = await resolveGoogleAvatarImage({
        userId: user.id,
        pictureUrl: picture,
        existingImage: user.image,
      });

      if (
        !user.googleId ||
        !user.name ||
        user.image !== resolvedImage ||
        (email_verified && !user.emailVerified)
      ) {
        loggers.auth.info('Updating existing user via Google OAuth', { email: maskEmail(email) });
        await authRepository.updateUser(user.id, {
          googleId: googleId || user.googleId,
          provider: user.provider === 'email' ? 'google' : user.provider,
          name: user.name || userName,
          image: resolvedImage,
          emailVerified: email_verified ? new Date() : user.emailVerified,
        });

        user = await authRepository.findUserById(user.id) || user;
        loggers.auth.info('User updated via Google OAuth', { userId: user.id });
      }
    } else {
      loggers.auth.info('Creating new user via Google OAuth', { email: maskEmail(email) });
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

      loggers.auth.info('New user created via Google OAuth', { userId: user.id });
    }

    // SEC-1: a new account on an org's verified email domain joins it (seat permitting). Never throws.
    await autoJoinVerifiedDomainAfterSignIn(user.id);

    let isNewlyProvisioned = false;
    try {
      const provisionedDrive = await provisionHomeDriveIfNeeded(user.id);
      if (provisionedDrive.created) {
        isNewlyProvisioned = true;
        if (!returnUrl.startsWith('/s/')) {
          returnUrl = `/d/${provisionedDrive.driveId}`;
        }
      }
    } catch (error) {
      loggers.auth.error('Failed to provision Home drive', error as Error, {
        userId: user.id,
        provider: 'google',
      });
    }

    await revokeSessionsForLogin(user.id, deviceId, 'new_login', 'Google OAuth');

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
      return NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl));
    }

    const csrfToken = generateCSRFToken(sessionClaims.sessionId);

    try {
      await resetDistributedRateLimit(`oauth:callback:ip:${clientIP}`);
    } catch (error) {
      loggers.auth.warn('Rate limit reset failed after successful OAuth callback', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    auditRequest(req, {
      eventType: 'auth.login.success',
      userId: user.id,
      sessionId: sessionClaims.sessionId,
      details: { method: 'Google OAuth' },
    });
    trackAuthEvent(user.id, 'login', {
      email: maskEmail(email),
      ip: clientIP,
      provider: 'google',
      userAgent: req.headers.get('user-agent')
    });

    // Invite consumption runs BEFORE platform branching so desktop/iOS users
    // who arrived with `?invite=<token>` don't have their invite silently
    // dropped at the deep-link handoff. The invite is fully consumed (the
    // membership row is created) regardless of platform; deep-link clients
    // get `invitedDriveId` as a query param for forward-compatible routing.
    const oauthInviteResult = await consumeAnyInviteIfPresent({
      request: req,
      inviteToken: verifiedState.inviteToken,
      user: { id: user.id, suspendedAt: user.suspendedAt },
      isNewUser: wasNewUser,
      email,
    });

    // After session creation, drain any other pending drive/page invites that
    // were waiting for this email. Connection invites are also consumed but
    // their `connections` row stays in PENDING — see consumeAllInvitesForEmail.
    await consumeAllInvitesForEmail({
      request: req,
      email,
      user: { id: user.id, suspendedAt: user.suspendedAt },
      now: new Date(),
    });

    // DESKTOP PLATFORM: Redirect with tokens encoded in URL
    // OAuth callbacks happen via browser redirect from Google, so we can't return JSON
    // The desktop app (Electron) intercepts the redirect URL and extracts the tokens
    if (platform === 'desktop') {
      if (!deviceId) {
        loggers.auth.error('Desktop OAuth callback missing deviceId', {
          userId: user.id,
          email: maskEmail(user.email),
        });
          return NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl));
      }

      // Generate device token (now opaque ps_dev_* token)
      const { deviceToken: deviceTokenValue } = await validateOrCreateDeviceToken({
        authentication,
        providedDeviceToken: undefined,
        userId: user.id,
        deviceId: deviceId,
        platform: 'desktop',
        tokenVersion: user.tokenVersion,
        deviceName: deviceName || req.headers.get('user-agent') || 'Desktop App',
        userAgent: req.headers.get('user-agent') || undefined,
        ipAddress: clientIP !== 'unknown' ? clientIP : undefined,
      });

      await resetDistributedRateLimit(`oauth:callback:ip:${clientIP}`).catch(err => {
        loggers.auth.warn('Rate limit reset failed', {
          error: err instanceof Error ? err.message : String(err),
          ip: clientIP,
        });
      });

      trackAuthEvent(user.id, 'login', {
        email: maskEmail(email),
        ip: clientIP,
        provider: 'google-oauth',
        platform: 'desktop',
        userAgent: req.headers.get('user-agent'),
      });

      // SECURE TOKEN HANDOFF: Generate one-time exchange code
      // Tokens are stored server-side in Postgres (auth_handoff_tokens); only the opaque code appears in URL
      // This prevents token leakage in nginx logs, browser history, referer headers
      const exchangeCode = await createExchangeCode({
        sessionToken,
        csrfToken,
        deviceToken: deviceTokenValue,
        provider: 'google',
        userId: user.id,
        createdAt: Date.now(),
      });

      // Build deep link URL with only the opaque exchange code
      // Desktop app intercepts this and exchanges code for tokens via POST
      const deepLinkUrl = new URL(desktopDeepLink(verifiedState.shell, 'auth-exchange'));
      deepLinkUrl.searchParams.set('code', exchangeCode);
      deepLinkUrl.searchParams.set('provider', 'google');
      if (isNewlyProvisioned) {
        deepLinkUrl.searchParams.set('isNewUser', 'true');
      }
      if (oauthInviteResult.invitedDriveId) {
        deepLinkUrl.searchParams.set('invitedDriveId', oauthInviteResult.invitedDriveId);
      }

      loggers.auth.info('Desktop OAuth deep link bridge', {
        userId: user.id,
        provider: 'google',
        hasNewUserFlag: isNewlyProvisioned,
        invitedDriveId: oauthInviteResult.invitedDriveId ?? null,
      });

      return buildHandoffBridgeResponse(deepLinkUrl.toString(), "You're signed in");
    }

    // iOS PLATFORM: Same as desktop - use secure exchange code flow
    // Deliberately iOS only, though the state schema now accepts 'android'.
    //
    // Android's web OAuth does NOT stay in the Capacitor WebView:
    // `apps/android/capacitor.config.ts` allowlists only `pagespace.ai`, so a
    // provider host is handed to `Bridge.launchIntent()` and opens externally —
    // where a successful sign-in drops the session cookie in the wrong jar and
    // the app stays logged out. This deep link is exactly the fix for that, and
    // Phase C shipped the Android intent filter in anticipation of it.
    //
    // Two things must land before it may be emitted for Android, and the first is
    // a security precondition, not a plumbing one:
    //
    //  1. The handoff must be bound to the app that started the flow. Custom
    //     schemes are NOT exclusive on Android — any installed app may also
    //     register `pagespace://` and be offered in the chooser or set as the
    //     default handler — so an unbound one-time exchange code sent over this
    //     scheme is a code another app can claim. `apps/android/README.md`
    //     ("Deep links: what ships, and what is deliberately deferred") states
    //     this as a precondition in as many words.
    //  2. Something has to consume it. Nothing listens for the `@capacitor/app`
    //     `appUrlOpen` event on EITHER platform, so a captured code is silently
    //     dropped today (same file, "Prerequisite 2 — link routing in the web
    //     app").
    //
    // Widening the state enum removes the blocker Phase C named. Emitting the
    // link before (1) would trade a wrong-cookie-jar failure for a credential
    // that can be intercepted — strictly worse — and before (2) it would not
    // work at all.
    if (platform === 'ios') {
      // Generate deviceId if not provided
      const iosDeviceId = deviceId || createId();

      // Generate device token
      const { deviceToken: deviceTokenValue } = await validateOrCreateDeviceToken({
        authentication,
        providedDeviceToken: undefined,
        userId: user.id,
        deviceId: iosDeviceId,
        platform: 'ios',
        tokenVersion: user.tokenVersion,
        deviceName: deviceName || req.headers.get('user-agent') || 'iOS App',
        userAgent: req.headers.get('user-agent') || undefined,
        ipAddress: clientIP !== 'unknown' ? clientIP : undefined,
      });

      await resetDistributedRateLimit(`oauth:callback:ip:${clientIP}`).catch(err => {
        loggers.auth.warn('Rate limit reset failed', {
          error: err instanceof Error ? err.message : String(err),
          ip: clientIP,
        });
      });

      trackAuthEvent(user.id, 'login', {
        email: maskEmail(email),
        ip: clientIP,
        provider: 'google-oauth',
        platform: 'ios',
        userAgent: req.headers.get('user-agent'),
      });

      // SECURE TOKEN HANDOFF: Generate one-time exchange code
      // Tokens are stored server-side in Postgres (auth_handoff_tokens); only the opaque code appears in URL
      const exchangeCode = await createExchangeCode({
        sessionToken,
        csrfToken,
        deviceToken: deviceTokenValue,
        provider: 'google',
        userId: user.id,
        createdAt: Date.now(),
      });

      // Build deep link URL with only the opaque exchange code
      // iOS is a separate Capacitor app that registers `pagespace://`
      // itself; the desktop shell variant does not apply here.
      const deepLinkUrl = new URL('pagespace://auth-exchange');
      deepLinkUrl.searchParams.set('code', exchangeCode);
      deepLinkUrl.searchParams.set('provider', 'google');
      if (isNewlyProvisioned) {
        deepLinkUrl.searchParams.set('isNewUser', 'true');
      }
      if (oauthInviteResult.invitedDriveId) {
        deepLinkUrl.searchParams.set('invitedDriveId', oauthInviteResult.invitedDriveId);
      }

      loggers.auth.info('iOS OAuth deep link redirect', {
        userId: user.id,
        provider: 'google',
        hasNewUserFlag: isNewlyProvisioned,
        invitedDriveId: oauthInviteResult.invitedDriveId ?? null,
      });

      return NextResponse.redirect(deepLinkUrl.toString());
    }

    let webDeviceTokenValue: string | undefined;
    if (deviceId) {
      try {
        webDeviceTokenValue = await createWebDeviceToken({
          authentication,
          userId: user.id, deviceId, tokenVersion: user.tokenVersion,
          deviceName: deviceName || req.headers.get('user-agent') || 'Web Browser',
          userAgent: req.headers.get('user-agent') || undefined,
          ipAddress: clientIP !== 'unknown' ? clientIP : undefined,
        });
      } catch (error) {
        loggers.auth.warn('Failed to create device token', {
          userId: user.id, error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (oauthInviteResult.orgLandingPath) {
      // ORG-3: the org hub once joined; the invite page (which says why) when refused.
      returnUrl = oauthInviteResult.orgLandingPath;
    } else if (oauthInviteResult.kind === 'page' && oauthInviteResult.invitedDriveId && oauthInviteResult.invitedPageId) {
      returnUrl = `/d/${oauthInviteResult.invitedDriveId}/files/${oauthInviteResult.invitedPageId}?invited=1`;
    } else if (oauthInviteResult.kind === 'connection') {
      returnUrl = `/account/connections?connection_requested=1`;
    } else if (oauthInviteResult.invitedDriveId) {
      returnUrl = `/d/${oauthInviteResult.invitedDriveId}?invited=1`;
    } else if (oauthInviteResult.inviteError) {
      returnUrl = withInviteError(returnUrl, oauthInviteResult.inviteError);
    }

    const redirectUrl = new URL(returnUrl, baseUrl);
    redirectUrl.searchParams.set('auth', 'success');

    const headers = new Headers();
    // The one place this branch sets a session, gated on the browser-binding
    // nonce. A missing/expired cookie sends them back to the sign-in page to
    // start again (the early check handles this for most cases; this is the
    // final gate).
    const bound = appendWebSessionIfNonceValid({
      req,
      headers,
      provider: 'google',
      sessionToken,
      webDeviceToken: webDeviceTokenValue,
      stateNonce: verifiedState.nonce,
    });
    if (!bound) {
      loggers.auth.warn('Web sign-in did not finish in the browser it started in', { provider: 'google' });
      return NextResponse.redirect(signinRetryUrl(baseUrl, verifiedState));
    }

    return NextResponse.redirect(redirectUrl, { headers });

  } catch (error) {
    loggers.auth.error('Google OAuth callback error', error as Error);
    auditRequest(req, {
      eventType: 'auth.login.failure',
      riskScore: 0.3,
      details: { reason: 'google_oauth_error' },
    });
    const errorRedirectBase = process.env.NEXTAUTH_URL || process.env.WEB_APP_URL || new URL(req.url).origin;
    return NextResponse.redirect(new URL('/auth/signin?error=oauth_error', errorRedirectBase));
  }
}
