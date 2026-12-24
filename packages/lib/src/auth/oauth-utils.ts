/**
 * OAuth Utility Functions for Mobile Authentication
 *
 * This module provides shared OAuth verification and user management logic
 * that can be used across different providers (Google, Apple, GitHub, etc.)
 */

import { OAuth2Client } from 'google-auth-library';
import { verifyAppleJwt } from './apple/apple-jwt';
import { users } from '@pagespace/db/schema/auth';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { createId } from '@paralleldrive/cuid2';
import { loggers } from '../logging/logger-config';
import { OAuthProvider, type OAuthUserInfo, type OAuthVerificationResult } from './oauth-types';
import { resolveOAuthMatch } from './oauth-account-match';
import { userEmailMatch, prepareUserWrite, decryptUserRow } from './user-repository';

type UserRecord = typeof users.$inferSelect;

/**
 * Result of reconciling an OAuth identity against existing accounts.
 *
 * `rejected` is the M5 takeover guard: an unverified provider email collided
 * with an existing account, so the caller MUST deny the sign-in rather than
 * authenticate as (or create) that account.
 */
export type OAuthLinkResult =
  | { status: 'linked'; user: UserRecord }
  | { status: 'rejected'; reason: 'unverified_email_conflict' };

/**
 * Verify Google ID token and extract user information
 */
export async function verifyGoogleIdToken(idToken: string): Promise<OAuthVerificationResult> {
  try {
    if (!process.env.GOOGLE_OAUTH_CLIENT_ID) {
      return {
        success: false,
        error: 'Google OAuth client ID not configured',
      };
    }

    // Build array of valid client IDs (web + iOS)
    const validAudiences = [process.env.GOOGLE_OAUTH_CLIENT_ID];
    if (process.env.GOOGLE_OAUTH_IOS_CLIENT_ID) {
      validAudiences.push(process.env.GOOGLE_OAUTH_IOS_CLIENT_ID);
    }

    const client = new OAuth2Client(process.env.GOOGLE_OAUTH_CLIENT_ID);

    const ticket = await client.verifyIdToken({
      idToken,
      audience: validAudiences, // Accept tokens from both web and iOS clients
    });

    const payload = ticket.getPayload();

    if (!payload || !payload.email) {
      return {
        success: false,
        error: 'Invalid ID token: missing required claims',
      };
    }

    const userInfo: OAuthUserInfo = {
      providerId: payload.sub,
      email: payload.email,
      emailVerified: payload.email_verified || false,
      name: payload.name,
      picture: payload.picture,
      provider: OAuthProvider.GOOGLE,
    };

    return {
      success: true,
      userInfo,
      audience: typeof payload.aud === 'string' ? payload.aud : undefined,
      authorizedParty: typeof payload.azp === 'string' ? payload.azp : undefined,
    };
  } catch (error) {
    // SECURITY: Never log token values - only log error type
    loggers.auth.error('Google ID token verification failed', error as Error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Token verification failed',
    };
  }
}

/**
 * Verify Apple ID token and extract user information
 * Uses Apple's public keys to verify the JWT signature
 */
export async function verifyAppleIdToken(
  idToken: string,
  options?: { audiences?: readonly string[] },
): Promise<OAuthVerificationResult> {
  try {
    // Accepted audiences. By default both clients (iOS app + web service ID), so
    // the native route keeps working. A caller may pass an explicit list to pin
    // the token to a single client — the web callback pins it to the web service
    // ID, so an id_token minted for the native client is not accepted there.
    const validClientIds: string[] = options?.audiences
      ? options.audiences.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [process.env.APPLE_CLIENT_ID, process.env.APPLE_SERVICE_ID].filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        );

    if (validClientIds.length === 0) {
      return {
        success: false,
        error: 'Apple Sign-In not configured',
      };
    }

    // Verify the ID token against Apple's published keys (PageSpace-owned JWKS
    // cache: timeout, single-flight, throttled refresh, never emptied).
    const verification = await verifyAppleJwt(idToken, { audience: validClientIds });
    if (!verification.ok) {
      loggers.auth.warn('Apple ID token verification failed', { reason: verification.reason });
      return { success: false, error: verification.reason };
    }
    const payload = verification.claims;

    if (typeof payload.sub !== 'string' || typeof payload.email !== 'string' || !payload.email) {
      return {
        success: false,
        error: 'Invalid ID token: missing required claims',
      };
    }

    // Apple provides 'sub' as the unique user identifier
    // Note: Apple may provide name only on first sign-in, it's not in the ID token
    // The name comes from the authorization response, not the token itself
    const userInfo: OAuthUserInfo = {
      providerId: payload.sub,
      email: payload.email,
      emailVerified: payload.email_verified === 'true' || payload.email_verified === true,
      // Apple doesn't include name in the ID token - it comes from the auth response
      // We'll handle this in the native endpoint by accepting name from the request
      name: undefined,
      picture: undefined, // Apple doesn't provide profile pictures
      provider: OAuthProvider.APPLE,
    };

    return {
      success: true,
      userInfo,
      // Single audience: `verifyIdToken` only accepted the token because `aud`
      // is one of validClientIds. Apple's /auth/token and /auth/revoke must be
      // called with this same client.
      audience: typeof payload.aud === 'string' ? payload.aud : undefined,
      // The `nonce` Apple echoed back, when the sign-in sent one. The web
      // callback ties this to the sign-in that started it.
      nonce: typeof payload.nonce === 'string' ? payload.nonce : undefined,
    };
  } catch (error) {
    // SECURITY: Never log token values - only log error type
    loggers.auth.error('Apple ID token verification failed', error as Error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Token verification failed',
    };
  }
}

/**
 * Main OAuth verification dispatcher
 * Routes to provider-specific verification function
 */
export async function verifyOAuthIdToken(
  provider: OAuthProvider,
  idToken: string
): Promise<OAuthVerificationResult> {
  switch (provider) {
    case OAuthProvider.GOOGLE:
      return verifyGoogleIdToken(idToken);
    case OAuthProvider.APPLE:
      return verifyAppleIdToken(idToken);
    default:
      return {
        success: false,
        error: `Unsupported OAuth provider: ${provider}`,
      };
  }
}

/**
 * Create new user or link OAuth provider to existing user.
 *
 * SECURITY (M5): provider-subject and email lookups are performed SEPARATELY and
 * reconciled through {@link resolveOAuthMatch}. An EXISTING account is matched by
 * raw email only when the provider asserts the email is verified — an unverified
 * email that collides with an existing account is rejected, never linked.
 *
 * Returns `{ status: 'linked', user }` on success, or
 * `{ status: 'rejected', reason: 'unverified_email_conflict' }` when the caller
 * must deny the sign-in.
 */
export async function createOrLinkOAuthUser(userInfo: OAuthUserInfo): Promise<OAuthLinkResult> {
  const { providerId, email, emailVerified, name, picture, provider } = userInfo;

  // Create fallback name if provider doesn't provide one
  const userName = name || email.split('@')[0] || 'User';

  // Map provider enum to database provider column
  const providerDbValue = provider === OAuthProvider.GOOGLE ? 'google'
    : provider === OAuthProvider.APPLE ? 'apple'
    : 'email';

  // Look up the provider-subject match and the email match independently so the
  // verified-email link rule can be enforced (never collapse them into one OR).
  const subMatch = provider === OAuthProvider.GOOGLE
    ? await db.query.users.findFirst({ where: eq(users.googleId, providerId) })
    : provider === OAuthProvider.APPLE
      ? await db.query.users.findFirst({ where: eq(users.appleId, providerId) })
      : undefined;
  const emailMatch = await db.query.users.findFirst({ where: userEmailMatch(email) });

  const decision = resolveOAuthMatch({
    providerSubMatch: !!subMatch,
    emailMatch: !!emailMatch,
    emailVerified: emailVerified === true,
    email,
  });

  if (decision === 'reject') {
    loggers.auth.warn('Blocked OAuth account link: unverified email matches existing account', {
      provider: providerDbValue,
    });
    return { status: 'rejected', reason: 'unverified_email_conflict' };
  }

  let user = decision === 'use-sub' ? subMatch
    : decision === 'use-email' ? emailMatch
    : undefined;

  if (user) {
    // Update existing user with OAuth provider ID if not set
    const updateData: Partial<{
      emailVerified: Date | null;
      googleId: string;
      appleId: string;
      provider: 'email' | 'google' | 'apple';
      name: string;
      image: string;
    }> = {
      emailVerified: emailVerified ? new Date() : user.emailVerified,
    };

    // Update provider-specific ID
    if (provider === OAuthProvider.GOOGLE && !user.googleId) {
      updateData.googleId = providerId;
    }
    if (provider === OAuthProvider.APPLE && !user.appleId) {
      updateData.appleId = providerId;
    }

    // Update provider field to the OAuth provider
    updateData.provider = providerDbValue;

    // Update name if missing
    if (!user.name) {
      updateData.name = userName;
    }

    // Update image if different
    if (picture && user.image !== picture) {
      updateData.image = picture;
    }

    // Apply updates if there are any changes
    if (Object.keys(updateData).length > 0) {
      // Encrypt PII (name) per the rollout flag before persisting. Email is not
      // changed on link, so no emailBidx recompute is needed here.
      await db.update(users)
        .set(await prepareUserWrite(updateData))
        .where(eq(users.id, user.id));

      // Refetch user to get updated data
      user = await db.query.users.findFirst({
        where: eq(users.id, user.id),
      }) || user;
    }
  } else {
    // Create new user
    const baseUserData = {
      id: createId(),
      name: userName,
      email,
      emailVerified: emailVerified ? new Date() : null,
      image: picture || null,
      provider: providerDbValue as 'email' | 'google' | 'apple',
      tokenVersion: 0,
      role: 'user' as const,
      storageUsedBytes: 0,
      subscriptionTier: 'free' as const,
    };

    // Add provider-specific ID based on provider
    const newUserData = provider === OAuthProvider.GOOGLE
      ? { ...baseUserData, googleId: providerId }
      : provider === OAuthProvider.APPLE
      ? { ...baseUserData, appleId: providerId }
      : baseUserData;

    const [newUser] = await db.insert(users)
      .values(await prepareUserWrite(newUserData))
      .returning();

    user = newUser;
  }

  // Decrypt PII at the edge so callers (and the returned row) see plaintext
  // email/name regardless of whether the row is ciphertext or legacy plaintext.
  const decryptedUser = await decryptUserRow(user);

  // Drive provisioning is NOT done here. Callers provision the user's Home
  // drive (provisionHomeDriveIfNeeded) so account creation/linking stays
  // drive-agnostic and every signup path shares one provisioning invariant.
  return { status: 'linked', user: decryptedUser };
}
