'use client';

import { fetchJSON, post } from '@/imago/retained/lib/auth/auth-fetch';
import { attemptStepUp, runWebauthnStepUp } from '@/imago/retained/lib/auth/step-up-ceremony';
import type { OrgSignInDenialCode } from '@/imago/retained/lib/auth/org-sign-in-denial';

/**
 * Re-running a sign-in ceremony for the CURRENT session (D-OW-45). Reuses the step-up ceremony, bound to this session
 * (GET /api/auth/reauthenticate), then asks the server to stamp the evidence the ceremony earned
 * (POST /api/auth/reauthenticate). The client never says what it proved; the server reads it from the grant.
 *
 *   - strong sign-in: a passkey with user verification, nothing else (an emailed link would not satisfy it);
 *   - maximum age: the person's passkey, or an emailed link when they have none.
 */
export type SessionReauthOutcome = { status: 'done' } | { status: 'awaiting_email' };

/** Where an emailed confirmation link lands: apps/web's edge page, which finishes the job for this browser's session. */
export const REAUTH_RETURN_PATH = '/auth/reauthenticate';

async function actionBinding(): Promise<Record<string, string>> {
  const { actionBinding: binding } = await fetchJSON<{ actionBinding: Record<string, string> }>('/api/auth/reauthenticate');
  return binding;
}

export async function reauthenticateCurrentSession(requirement: OrgSignInDenialCode): Promise<SessionReauthOutcome> {
  const binding = await actionBinding();
  if (requirement === 'org_strong_sign_in_required') {
    await post('/api/auth/reauthenticate', { stepUpToken: await runWebauthnStepUp(binding) });
    return { status: 'done' };
  }
  const attempt = await attemptStepUp(binding, REAUTH_RETURN_PATH);
  if (attempt.status === 'awaiting_email') return attempt;
  await post('/api/auth/reauthenticate', { stepUpToken: attempt.stepUpToken });
  return { status: 'done' };
}
