import { purgePendingSetups } from '@/lib/orgs/pending-setup';
import { forgetOpenTabs } from '@/lib/auth/session-end';
import { useAuthStore } from '@/stores/useAuthStore';
import { useOrgReauthStore } from '@/stores/useOrgReauthStore';
import { leaveWithoutReturn } from '@/lib/auth/resolve-signin-next';
import { SIGN_IN_PATH } from './sign-in-url';

/**
 * Web's logout route. Root-relative on purpose: fetch() does not add imago's
 * basePath, and imago is served same-origin with apps/web, so this is web's
 * route. It revokes the session and clears the session cookies itself, and
 * revokes the device token named in the body (by value, or by device id).
 */
export const LOGOUT_ENDPOINT = '/api/auth/logout';

/**
 * How long sign-out waits to read the device store. The iOS Keychain can hang
 * during app launch (classic bounds the same read with the same 3s); a sign-out
 * that never finishes is worse than one that cannot name its device token.
 */
export const DEVICE_READ_TIMEOUT_MS = 3000;

/** What a device keeps to recover a session without the user: its long-lived device token. */
export type DeviceCredentials = {
  readonly deviceToken: string | null;
  readonly deviceId: string | null;
};

/**
 * The device's own session store: the Keychain on iOS and Android, safeStorage
 * on desktop, localStorage on the web (classic's PlatformStorage).
 */
export type DeviceSession = {
  readonly platform: string;
  /** The stored credentials; null when the device holds none. */
  read: () => Promise<DeviceCredentials | null>;
  /** Forget them on this device. */
  clear: () => Promise<void>;
};

type SignOutIO = {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** A full-page navigation: sign-in is classic's page, outside imago's router. */
  navigate: (url: string) => void;
  device: DeviceSession;
  /** Stop push notifications reaching this device for this account; needs the live session. */
  unregisterPush: () => Promise<void>;
};

const readWithin = async (device: DeviceSession): Promise<DeviceCredentials | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), DEVICE_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([device.read(), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Sign out the way classic's logout does, then land on sign-in.
 *
 * Revoking the session cookie alone is not a sign-out: the device token
 * (90 days, in the Keychain on iOS, in localStorage on the web) survives it,
 * and classic's sign-in page silently mints a new session from it, landing
 * the user back in classic. So the logout call names the device token for the
 * server to revoke, and the device forgets it whatever the server answered.
 * The push token goes first, while the session it is authorised by still lives.
 *
 * Lands on sign-in even when any of this fails, as classic's logout does: the
 * user asked to leave, and sign-in is where a still-valid session is noticed.
 */
export async function signOut({ fetch, navigate, device, unregisterPush }: SignOutIO): Promise<void> {
  try {
    const stored = await readWithin(device);
    await unregisterPush().catch(() => undefined);
    await fetch(LOGOUT_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      // undefined fields drop out of the JSON: no token is sent when none is stored.
      body: JSON.stringify({
        deviceToken: stored?.deviceToken ?? undefined,
        deviceId: stored?.deviceId ?? undefined,
        platform: device.platform,
      }),
    });
  } catch {
    // Nothing to recover: the cleanup and landing below happen either way.
  } finally {
    // Before the device forgets the session: on desktop that alone ends it on screen.
    leaveWithoutReturn();
    await device.clear().catch(() => undefined);
    purgePendingSetups();
    useOrgReauthStore.getState().dismiss();
    useAuthStore.getState().endSession();
    forgetOpenTabs();
    navigate(SIGN_IN_PATH);
  }
}
