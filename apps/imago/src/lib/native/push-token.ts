// The push token this device registered with the server, so sign-out can take
// it back (classic: usePushNotifications' unregisterToken).
//
// Registering for push is the native bootstrap's job (imago-native-bootstrap):
// it calls setRegisteredPushToken() once the server has accepted the token, and
// with null if it unregisters. This module is the seam between that and
// sign-out, and holds nothing else. Until something registers, there is no
// token and sign-out sends nothing.

import type { ApiClient } from '@/api/client';

/** apps/web's push-token route (apps/web/src/app/api/notifications/push-tokens/route.ts). */
export const PUSH_TOKENS_ENDPOINT = '/api/notifications/push-tokens';

let registered: string | null = null;

/** Record the token the server now holds for this device, or null for none. */
export function setRegisteredPushToken(token: string | null): void {
  registered = token;
}

export function registeredPushToken(): string | null {
  return registered;
}

/**
 * Remove this device's push token from the signed-in account. Runs while the
 * session still lives (the route needs it), and never refreshes or leaves on a
 * 401: it is called by sign-out, which is ending that session anyway.
 */
export async function unregisterPushToken(client: ApiClient): Promise<void> {
  const token = registered;
  if (token === null) return;
  await client.apiFetch(PUSH_TOKENS_ENDPOINT, { method: 'DELETE', json: { token }, onUnauthorized: 'fail' });
  if (registered === token) registered = null;
}
