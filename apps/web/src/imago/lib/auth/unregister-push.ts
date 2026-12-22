// Taking this device's push token back at sign-out (classic: usePushNotifications'
// unregisterToken). The token is the one the native push hook recorded in
// lib/native/push-token once the server accepted it.

import type { ApiClient } from '@/imago/api/client';
import { registeredPushToken, setRegisteredPushToken } from '@/imago/lib/native/push-token';

/** apps/web's push-token route (apps/web/src/app/api/notifications/push-tokens/route.ts). */
export const PUSH_TOKENS_ENDPOINT = '/api/notifications/push-tokens';

/**
 * Remove this device's push token from the signed-in account. Runs while the
 * session still lives (the route needs it), and never refreshes or leaves on a
 * 401: it is called by sign-out, which is ending that session anyway.
 */
export async function unregisterPushToken(client: ApiClient): Promise<void> {
  const token = registeredPushToken();
  if (token === null) return;
  await client.apiFetch(PUSH_TOKENS_ENDPOINT, { method: 'DELETE', json: { token }, onUnauthorized: 'fail' });
  if (registeredPushToken() === token) setRegisteredPushToken(null);
}
