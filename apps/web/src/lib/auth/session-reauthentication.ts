'use client';

import { post } from '@/lib/auth/auth-fetch';
import { readStepUpTokenFromHash, stripStepUpTokenFromHash } from '@/lib/auth/step-up-ceremony';

/** Where an emailed confirmation link lands: apps/web's edge page, which finishes the job for this browser's session. */
export const REAUTH_RETURN_PATH = '/auth/reauthenticate';

/**
 * The landing half of the emailed link (/auth/reauthenticate): given a `#step_up_token=…` fragment, stamp the grant on
 * this session and strip the token from the address bar. False when there was nothing to finish.
 */
export async function completeEmailedReauthentication(location: Pick<Location, 'hash' | 'pathname'>): Promise<boolean> {
  const stepUpToken = readStepUpTokenFromHash(location.hash);
  if (!stepUpToken) return false;
  window.history.replaceState(null, '', `${location.pathname}${stripStepUpTokenFromHash(location.hash)}`);
  await post('/api/auth/reauthenticate', { stepUpToken });
  return true;
}
