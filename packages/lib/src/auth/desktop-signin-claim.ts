/**
 * Desktop sign-in single-use claim.
 *
 * The desktop Apple return is delivered to the browser as a form POST and then
 * drives the account, session and device-token work for that sign-in. This
 * records, once per sign-in, that the return has been processed, so the work
 * runs a single time for a given return.
 *
 * Storage: Postgres `auth_handoff_tokens`, kind='desktop-signin-claim'. The
 * claim key is the hash of the sign-in's login nonce, which the signed OAuth
 * state carries; the TTL is longer than that state's lifetime, so a claim
 * outlives any state that could still verify.
 *
 * Fails closed: if the claim cannot be recorded (already present, or a DB
 * error), it returns `false` and the caller does no account work.
 *
 * @module @pagespace/lib/auth/desktop-signin-claim
 */

import { hashToken } from './token-utils';
import { db } from '@pagespace/db/db';
import { authHandoffTokens } from '@pagespace/db/schema/auth-handoff-tokens';
import { loggers } from '../logging/logger-config';

const DESKTOP_SIGNIN_CLAIM_KIND = 'desktop-signin-claim';
// Longer than the signed OAuth state's 10-minute lifetime.
const DESKTOP_SIGNIN_CLAIM_TTL_SECONDS = 15 * 60;

/**
 * Atomically claim a desktop sign-in by the hash of its login nonce. Returns
 * `true` only when this call recorded the claim (a row was inserted). A nonce
 * already claimed, a missing nonce, or any DB error returns `false`.
 */
export async function claimDesktopSignin(
  nonce: string | undefined | null,
): Promise<boolean> {
  if (!nonce || typeof nonce !== 'string') {
    return false;
  }

  const tokenHash = hashToken(nonce);
  const expiresAt = new Date(
    Date.now() + DESKTOP_SIGNIN_CLAIM_TTL_SECONDS * 1000,
  );

  try {
    const inserted = await db
      .insert(authHandoffTokens)
      .values({
        tokenHash,
        kind: DESKTOP_SIGNIN_CLAIM_KIND,
        payload: {},
        expiresAt,
      })
      .onConflictDoNothing({
        target: [authHandoffTokens.tokenHash, authHandoffTokens.kind],
      })
      .returning({ tokenHash: authHandoffTokens.tokenHash });
    return inserted.length > 0;
  } catch (error) {
    loggers.auth.error('Desktop sign-in claim DB error', error as Error);
    return false;
  }
}
