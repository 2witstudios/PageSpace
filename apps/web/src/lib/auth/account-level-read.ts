import { NextResponse } from 'next/server';
import type { AuthResult } from './index';

/**
 * Admit a read of the caller's OWN account-wide data (global-assistant
 * conversations) only for a credential that speaks for the whole account: a
 * signed-in session, an all-drives key, or an account-scoped OAuth token.
 *
 * A drive-scoped key is a grant to specific drives, and a global-assistant
 * transcript belongs to no drive: it can quote any of the user's drives, so a
 * key limited to one of them must not read it. A manage-keys-only token has no
 * content access at all. Both are refused rather than filtered, so the caller
 * learns why instead of seeing an empty history.
 *
 * Pure over the auth result (no I/O), so routes that mock `@/lib/auth` can
 * still exercise it for real.
 */
export function refuseUnlessAccountLevel(auth: AuthResult): NextResponse | null {
  switch (auth.tokenType) {
    case 'session':
      return null;
    case 'mcp':
      return auth.allowedDriveIds.length === 0 ? null : refusal();
    case 'oauth':
      return auth.scopes.account && !auth.scopes.manageKeys && auth.allowedDriveIds.length === 0 ? null : refusal();
    case 'service':
      return refusal();
  }
}

function refusal(): NextResponse {
  return NextResponse.json(
    {
      error: 'This credential is limited to specific drives and cannot read account-wide conversations. Use a key with access to all drives.',
      code: 'token_scope_refused',
    },
    { status: 403 },
  );
}
