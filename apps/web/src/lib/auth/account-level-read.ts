import { NextResponse } from 'next/server';
import { isDriveScopedPrincipal, isManageKeysOnly, isScopedOAuthAuth, type AuthResult } from './index';

/**
 * Admit a read of the caller's OWN account-wide data (global-assistant
 * conversations) only for a credential that speaks for the whole account: a
 * signed-in session, an all-drives key, or an account-scoped OAuth token.
 *
 * A drive-scoped key is a grant to specific drives, and a global-assistant
 * transcript belongs to no drive: it can quote any of the user's drives, so a
 * key limited to one of them must not read it. A manage-keys-only token has no
 * content access at all, and a dispatched service worker is never the account.
 * All are refused rather than filtered, so the caller learns why instead of
 * seeing an empty history.
 *
 * Reads the key's drive scope ONLY through the ledgered predicates
 * (`isDriveScopedPrincipal`, `isScopedOAuthAuth`, `isManageKeysOnly`; see
 * packages/lib/src/__tests__/seams/key-scope-reads.seam.test.ts): this
 * function decides nothing from the raw scope itself.
 */
export function refuseUnlessAccountLevel(auth: AuthResult): NextResponse | null {
  if (auth.tokenType === 'session') return null;
  if (auth.tokenType === 'service') return accountLevelRefusal();
  return isLimitedToDrives(auth) ? accountLevelRefusal() : null;
}

/**
 * Whether the credential is confined to some drives (or to none), so it does
 * not speak for the whole account. A session never is. A dispatched worker is
 * when the credential that started it was.
 */
export function isLimitedToDrives(auth: AuthResult): boolean {
  if (auth.tokenType === 'session') return false;
  return isManageKeysOnly(auth) || isScopedOAuthAuth(auth) || isDriveScopedPrincipal(auth);
}

export function accountLevelRefusal(
  error = 'This credential is limited to specific drives and cannot read account-wide conversations. Use a key with access to all drives.',
): NextResponse {
  return NextResponse.json(
    {
      error,
      code: 'token_scope_refused',
    },
    { status: 403 },
  );
}
