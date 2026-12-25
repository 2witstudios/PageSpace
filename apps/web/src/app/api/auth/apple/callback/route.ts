import { z } from 'zod/v4';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { createExchangeCode } from '@pagespace/lib/auth/exchange-codes';
import { claimDesktopSignin } from '@pagespace/lib/auth/desktop-signin-claim';
import { validateOrCreateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';
import { SESSION_DURATION_MS } from '@pagespace/lib/auth/constants';
import { verifyAppleIdToken } from '@pagespace/lib/auth/oauth-utils';
import { captureAppleRefreshToken } from '@pagespace/lib/auth/apple/capture-apple-refresh-token';
import {
  checkDistributedRateLimit,
  resetDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
} from '@pagespace/lib/security/distributed-rate-limit';
import { createId } from '@paralleldrive/cuid2';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { maskEmail } from '@pagespace/lib/audit/mask-email';
import { revokeSessionsForLogin, createWebDeviceToken } from '@/lib/auth';
import { trackAuthEvent } from '@pagespace/lib/monitoring/activity-tracker';
import { NextResponse } from 'next/server';
import { desktopDeepLink } from '@/lib/auth/desktop-shell';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { getClientIP, isSafeReturnUrl } from '@/lib/auth';
import { verifyOAuthState } from '@/lib/auth/oauth-state';
import { appendWebSessionIfNonceValid, hasValidLoginNonce, usesWebSessionNonce, deriveOidcNonce } from '@/lib/auth/oauth-login-nonce';
import { secureCompare } from '@pagespace/lib/auth/secure-compare';
import { isDesktopShellRequest, openInBrowserResponse } from '@/lib/auth/browser-only-signin';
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

// Apple sends name info as JSON in the 'user' field (only on first authorization)
const appleUserSchema = z.object({
  name: z.object({
    firstName: z.string().optional(),
    lastName: z.string().optional(),
  }).optional(),
  email: z.string().optional(),
}).optional();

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
  url.searchParams.set('error', 'apple_login_retry');
  if (state.returnUrl && isSafeReturnUrl(state.returnUrl)) {
    url.searchParams.set('next', state.returnUrl);
  }
  if (state.inviteToken) url.searchParams.set('invite', state.inviteToken);
  return url;
}

/**
 * On desktop, send a failed return back to the app through its error deep link
 * (the way google/callback does), so the app stops waiting instead of leaving
 * the person on a browser page. 303 because Apple's callback is a POST. Returns
 * null for non-desktop platforms, so the caller falls back to its web redirect.
 */
function desktopAuthErrorResponse(
  platform: string,
  shell: unknown,
  errorCode: string = 'oauth_error',
): NextResponse | null {
  if (platform !== 'desktop') return null;
  return NextResponse.redirect(`${desktopDeepLink(shell, 'auth-error')}?error=${errorCode}`, {
    status: 303,
  });
}

/**
 * Apple OAuth callback endpoint.
 * Apple uses response_mode=form_post, so this receives a POST request.
 */
export async function POST(req: Request) {
  // Kept outside the try so the catch can send a desktop failure back to the app
  // through its error deep link, once the signed state has identified the
  // platform and shell. Defaults route non-desktop failures to the browser.
  let errorPlatform = 'web';
  let errorShell: unknown = undefined;
  try {
    // Desktop sign-in completes in the system browser. Apple posts this callback
    // from the browser via response_mode=form_post, so a desktop-shell webview
    // could reach it; mirror google/callback and send it to the browser. (Not an
    // address-navigable surface — included for consistency across the callbacks.)
    if (isDesktopShellRequest(req)) {
      return openInBrowserResponse();
    }

    // Parse form data (Apple uses application/x-www-form-urlencoded)
    // Note: Apple sends both 'code' and 'id_token' with response_type=code id_token.
    // The id_token alone authenticates the user; the code is exchanged afterwards,
    // out of band, only to keep a revocable refresh token (TN3194).
    const formData = await req.formData();
    const idToken = formData.get('id_token') as string | null;
    const authorizationCode = formData.get('code');
    const state = formData.get('state') as string | null;
    const userJson = formData.get('user') as string | null;
    const baseUrl = process.env.NEXTAUTH_URL || process.env.WEB_APP_URL || new URL(req.url).origin;

    // Verify state HMAC upfront — this is the server-side security gate
    const stateResult = state ? verifyOAuthState(state) : null;
    const verifiedState = stateResult?.status === 'valid' ? stateResult.data : null;

    // Single rejection guard: id_token + HMAC-verified state required
    // `error` is never a branch condition — only read as a UX hint inside
    if (!idToken || !verifiedState) {
      const errorHint = formData.get('error') as string | null;
      loggers.auth.warn('Apple OAuth callback rejected', {
        hasIdToken: !!idToken,
        hasState: !!state,
        stateStatus: stateResult?.status ?? 'missing',
        errorHint: errorHint ? String(errorHint).slice(0, 100) : 'none',
      });
      const errorType = errorHint === 'user_cancelled_authorize' ? 'access_denied' : 'oauth_error';
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.1,
        details: { reason: 'apple_oauth_rejected' },
      });

      if (verifiedState?.platform === 'desktop') {
        return NextResponse.redirect(
          `${desktopDeepLink(verifiedState?.shell, 'auth-error')}?error=${errorType}`,
          { status: 303 },
        );
      }
      return NextResponse.redirect(new URL(`/auth/signin?error=${encodeURIComponent(errorType)}`, baseUrl), { status: 303 });
    }

    // Past this point: id_token present + HMAC-verified state
    let returnUrl = isSafeReturnUrl(verifiedState.returnUrl)
      ? (verifiedState.returnUrl || '/d')
      : '/d';
    const platform = verifiedState.platform || 'web';
    errorPlatform = platform;
    errorShell = verifiedState.shell;
    const deviceId = verifiedState.deviceId;
    const deviceName = verifiedState.deviceName;

    // This callback finishes the browser sign-ins (web, android) and the desktop
    // app's system-browser sign-in (completed through a one-time exchange code
    // below). The iOS app signs in with Apple natively and never returns here;
    // refuse it before any account work and bounce it back to the app with an
    // error, rather than carry it further.
    if (platform === 'ios') {
      loggers.auth.warn('Apple callback received a native-platform return (not completed here)', { platform });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.1,
        details: { reason: 'apple_oauth_rejected' },
      });
      return NextResponse.redirect('pagespace://auth-error?error=oauth_error', { status: 303 });
    }

    // A browser sign-in sets a web session only when it finishes in the browser
    // it started in (the state's nonce matches the browser's cookie). Check that
    // here, before the account work, so a sign-in that won't finish does none of
    // it. The desktop app completes through an exchange code and carries no such
    // cookie; it is bound by the signed-state nonce check below and its
    // single-use exchange state, so it is not checked here.
    if (
      usesWebSessionNonce(platform) &&
      !hasValidLoginNonce({ req, provider: 'apple', stateNonce: verifiedState.nonce })
    ) {
      loggers.auth.warn('Web sign-in did not finish in the browser it started in', { provider: 'apple' });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.1,
        details: { reason: 'login_retry', provider: 'apple' },
      });
      return NextResponse.redirect(signinRetryUrl(baseUrl, verifiedState), { status: 303 });
    }

    const clientIP = getClientIP(req);

    // Rate limiting
    const ipRateLimit = await checkDistributedRateLimit(
      `oauth:callback:ip:${clientIP}`,
      DISTRIBUTED_RATE_LIMITS.LOGIN
    );
    if (!ipRateLimit.allowed) {
      return (
        desktopAuthErrorResponse(platform, verifiedState.shell, 'rate_limit') ??
        NextResponse.redirect(new URL('/auth/signin?error=rate_limit', baseUrl), { status: 303 })
      );
    }

    // Verify the ID token with Apple. This callback finishes web sign-ins only,
    // so the token must be the web Services ID's — an id_token minted for the
    // native client is not accepted here.
    if (!process.env.APPLE_SERVICE_ID) {
      loggers.auth.error('Apple callback missing APPLE_SERVICE_ID');
      return (
        desktopAuthErrorResponse(platform, verifiedState.shell) ??
        NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl), { status: 303 })
      );
    }
    const verificationResult = await verifyAppleIdToken(idToken, {
      audiences: [process.env.APPLE_SERVICE_ID],
    });

    if (!verificationResult.success || !verificationResult.userInfo) {
      loggers.auth.error('Apple ID token verification failed', {
        error: verificationResult.error,
      });
      return (
        desktopAuthErrorResponse(platform, verifiedState.shell) ??
        NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl), { status: 303 })
      );
    }

    // Tie the returned token to the sign-in that started it: Apple echoed the
    // `nonce` this browser's sign-in sent (a hash of its login nonce), and it
    // must match the hash of the login nonce in the signed state. Checked before
    // any account work. A sign-in that began before this shipped carries no
    // matching nonce and simply starts again.
    const expectedOidcNonce = typeof verifiedState.nonce === 'string' && verifiedState.nonce.length > 0
      ? deriveOidcNonce(verifiedState.nonce)
      : null;
    if (
      !expectedOidcNonce ||
      !verificationResult.nonce ||
      !secureCompare(verificationResult.nonce, expectedOidcNonce)
    ) {
      loggers.auth.warn('Apple sign-in return did not match the sign-in that started it', { provider: 'apple' });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.1,
        details: { reason: 'login_retry', provider: 'apple' },
      });
      return (
        desktopAuthErrorResponse(platform, verifiedState.shell) ??
        NextResponse.redirect(signinRetryUrl(baseUrl, verifiedState), { status: 303 })
      );
    }

    // Desktop return is applied once. The signed state carries the login nonce
    // of the sign-in that started; claim it on the server before any account,
    // session or device-token work. If the claim cannot be recorded, send the
    // app back through its error deep link and do nothing else.
    if (platform === 'desktop') {
      const claimed = await claimDesktopSignin(verifiedState.nonce);
      if (!claimed) {
        loggers.auth.warn('Apple desktop sign-in return was not claimed', { provider: 'apple' });
        auditRequest(req, {
          eventType: 'auth.login.failure',
          riskScore: 0.3,
          details: { reason: 'desktop_signin_not_claimed', provider: 'apple' },
        });
        return (
          desktopAuthErrorResponse(platform, verifiedState.shell) ??
          NextResponse.redirect(signinRetryUrl(baseUrl, verifiedState), { status: 303 })
        );
      }
    }

    const { providerId: appleId, email, emailVerified } = verificationResult.userInfo;

    if (!email) {
      loggers.auth.error('Missing required email from Apple');
      return (
        desktopAuthErrorResponse(platform, verifiedState.shell) ??
        NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl), { status: 303 })
      );
    }

    // Parse user info (Apple only sends this on first authorization)
    let givenName: string | undefined;
    let familyName: string | undefined;
    if (userJson) {
      try {
        const userData = JSON.parse(userJson);
        const parsed = appleUserSchema.safeParse(userData);
        if (parsed.success && parsed.data?.name) {
          givenName = parsed.data.name.firstName;
          familyName = parsed.data.name.lastName;
        }
      } catch {
        // SECURITY: Never log raw userJson - it contains PII (name, email)
        loggers.auth.warn('Failed to parse Apple user JSON', {
          userJsonLength: userJson?.length,
          parseError: true,
        });
      }
    }

    // Build user name from Apple-provided info
    const name = [givenName, familyName].filter(Boolean).join(' ') || undefined;
    const userName = name || email.split('@')[0] || 'User';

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
        provider: 'apple',
      });
      auditRequest(req, {
        eventType: 'auth.login.failure',
        riskScore: 0.8,
        userId: emailMatch?.id,
        details: { reason: 'apple_oauth_unverified_email_link_blocked' },
      });
      return (
        desktopAuthErrorResponse(platform, verifiedState.shell) ??
        NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl), { status: 303 })
      );
    }

    // Find or create user
    let user = matchedUser;
    const wasNewUser = !user;

    if (user) {
      // Update existing user if needed
      if (!user.appleId || !user.name) {
        loggers.auth.info('Updating existing user via Apple OAuth', { email: maskEmail(email) });
        await authRepository.updateUser(user.id, {
          appleId: appleId || user.appleId,
          provider: 'apple',
          name: user.name || userName,
          emailVerified: emailVerified ? new Date() : user.emailVerified,
        });

        user = await authRepository.findUserById(user.id) || user;
        loggers.auth.info('User updated via Apple OAuth', { userId: user.id });
      }
    } else {
      // Create new user
      loggers.auth.info('Creating new user via Apple OAuth', { email: maskEmail(email) });
      user = await authRepository.createUser({
        id: createId(),
        name: userName,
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
      loggers.auth.info('New user created via Apple OAuth', { userId: user.id });
    }

    // SEC-1: a new account on an org's verified email domain joins it (seat permitting). Never throws.
    await autoJoinVerifiedDomainAfterSignIn(user.id);

    // Provision the Home drive (idempotent)
    let isNewlyProvisioned = false;
    try {
      const provisionedDrive = await provisionHomeDriveIfNeeded(user.id);
      if (provisionedDrive.created) {
        isNewlyProvisioned = true;
        if (!returnUrl.startsWith('/s/')) {
          returnUrl = `/d/${provisionedDrive.driveId}`;
        }
      }
    } catch (provisionError) {
      loggers.auth.error('Failed to provision Home drive', provisionError as Error, {
        userId: user.id,
        provider: 'apple',
      });
    }

    await revokeSessionsForLogin(user.id, deviceId, 'new_login', 'Apple OAuth');

    // Create new session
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
      loggers.auth.error('Failed to validate newly created session', { userId: user.id });
      return (
        desktopAuthErrorResponse(platform, verifiedState.shell) ??
        NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl), { status: 303 })
      );
    }

    // TN3194: keep a revocable refresh token so account deletion can revoke the
    // Apple authorization. Called only once each platform's response is built,
    // and never awaited — sign-in must not wait on, or fail because of, Apple.
    const appleClientId = verificationResult.audience;
    const signedInUserId = user.id;
    const captureAppleTokenInBackground = () => {
      if (typeof authorizationCode !== 'string' || authorizationCode.length === 0 || !appleClientId) return;
      void captureAppleRefreshToken({
        userId: signedInUserId,
        code: authorizationCode,
        clientId: appleClientId,
        expectedSub: appleId,
        redirectUri: process.env.APPLE_REDIRECT_URI,
      }).catch((error: unknown) => {
        loggers.auth.warn('Apple refresh token capture threw', {
          userId: signedInUserId,
          reason: error instanceof Error ? error.name : 'unknown_error',
        });
      });
    };

    try {
      await resetDistributedRateLimit(`oauth:callback:ip:${clientIP}`);
    } catch (resetError) {
      loggers.auth.warn('Rate limit reset failed after successful Apple OAuth callback', {
        error: resetError instanceof Error ? resetError.message : String(resetError),
      });
    }

    auditRequest(req, {
      eventType: 'auth.login.success',
      userId: user.id,
      sessionId: sessionClaims.sessionId,
      details: { method: 'Apple OAuth' },
    });
    trackAuthEvent(user.id, 'login', {
      email: maskEmail(email),
      ip: clientIP,
      provider: 'apple',
      platform,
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

    await consumeAllInvitesForEmail({
      request: req,
      email,
      user: { id: user.id, suspendedAt: user.suspendedAt },
      now: new Date(),
    });

    // DESKTOP: hand the session back to the app through a one-time exchange code
    // in a deep link, the same path Google uses. The app opened this sign-in in
    // the system browser, so there is no web session to set here. When the app
    // forwarded an exchange state the deep link echoes it, and the updated app
    // completes only the return it required that exact state for.
    if (platform === 'desktop') {
      if (!deviceId) {
        loggers.auth.error('Desktop Apple OAuth callback missing deviceId', {
          userId: user.id,
          email: maskEmail(user.email),
        });
        return (
          desktopAuthErrorResponse(platform, verifiedState.shell) ??
          NextResponse.redirect(new URL('/auth/signin?error=oauth_error', baseUrl), { status: 303 })
        );
      }

      const { deviceToken: deviceTokenValue } = await validateOrCreateDeviceToken({
        authentication,
        providedDeviceToken: undefined,
        userId: user.id,
        deviceId,
        platform: 'desktop',
        tokenVersion: user.tokenVersion,
        deviceName: deviceName || req.headers.get('user-agent') || 'Desktop App',
        userAgent: req.headers.get('user-agent') || undefined,
        ipAddress: clientIP !== 'unknown' ? clientIP : undefined,
      });

      const csrfToken = generateCSRFToken(sessionClaims.sessionId);

      // Tokens are stored server-side (auth_handoff_tokens); only the opaque
      // code appears in the URL.
      const exchangeCode = await createExchangeCode({
        sessionToken,
        csrfToken,
        deviceToken: deviceTokenValue,
        provider: 'apple',
        userId: user.id,
        createdAt: Date.now(),
      });

      const deepLinkUrl = new URL(desktopDeepLink(verifiedState.shell, 'auth-exchange'));
      deepLinkUrl.searchParams.set('code', exchangeCode);
      deepLinkUrl.searchParams.set('provider', 'apple');
      if (verifiedState.exchangeState) {
        deepLinkUrl.searchParams.set('state', verifiedState.exchangeState);
      }
      if (isNewlyProvisioned) {
        deepLinkUrl.searchParams.set('isNewUser', 'true');
      }
      if (oauthInviteResult.invitedDriveId) {
        deepLinkUrl.searchParams.set('invitedDriveId', oauthInviteResult.invitedDriveId);
      }

      loggers.auth.info('Desktop OAuth deep link bridge', {
        userId: user.id,
        provider: 'apple',
        hasNewUserFlag: isNewlyProvisioned,
        invitedDriveId: oauthInviteResult.invitedDriveId ?? null,
      });

      const desktopResponse = buildHandoffBridgeResponse(deepLinkUrl.toString(), "You're signed in");
      captureAppleTokenInBackground();
      return desktopResponse;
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
    // start again — often all it takes, since the cookie is short-lived.
    const bound = appendWebSessionIfNonceValid({
      req,
      headers,
      provider: 'apple',
      sessionToken,
      webDeviceToken: webDeviceTokenValue,
      stateNonce: verifiedState.nonce,
    });
    if (!bound) {
      loggers.auth.warn('Web sign-in did not finish in the browser it started in', { provider: 'apple' });
      return NextResponse.redirect(signinRetryUrl(baseUrl, verifiedState), { status: 303 });
    }

    const webResponse = NextResponse.redirect(redirectUrl, { headers, status: 303 });
    captureAppleTokenInBackground();
    return webResponse;

  } catch (error) {
    loggers.auth.error('Apple OAuth callback error', error as Error);
    auditRequest(req, {
      eventType: 'auth.login.failure',
      riskScore: 0.3,
      details: { reason: 'apple_oauth_error' },
    });
    const errorRedirectBase = process.env.NEXTAUTH_URL || process.env.WEB_APP_URL || req.url;
    return (
      desktopAuthErrorResponse(errorPlatform, errorShell) ??
      NextResponse.redirect(new URL('/auth/signin?error=oauth_error', errorRedirectBase), { status: 303 })
    );
  }
}
