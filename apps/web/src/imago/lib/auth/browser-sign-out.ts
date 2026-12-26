'use client';

// Sign-out as the browser runs it: the page's API client, the device's own
// session store, a full-page landing. Both sign-out controls (the avatar menu
// and the account overview) call this, so they cannot drift apart again.

import { getBrowserApiClient } from '@/imago/api/client';
import { getPlatformStorage, type PlatformStorage } from '@/lib/auth/platform-storage';
import { signOut, type DeviceSession } from './sign-out';
import { unregisterPushToken } from './unregister-push';

/** Web's legacy device-token key, cleared on every platform. */
const LEGACY_DEVICE_TOKEN_KEY = 'deviceToken';

/**
 * The platform store as sign-out's device session: the Keychain on iOS
 * and Android, safeStorage on desktop, localStorage on the web.
 */
export function deviceSessionOf(storage: PlatformStorage, local: Pick<Storage, 'removeItem'> | null): DeviceSession {
  return {
    platform: storage.platform,
    signingOut: async () => { await storage.signingOut?.(); },
    read: async () => {
      const stored = await storage.getStoredSession();
      return stored === null ? null : { deviceToken: stored.deviceToken, deviceId: stored.deviceId || null };
    },
    clear: async () => {
      try {
        // A web-flow sign-in inside the app's WebView leaves its token here too. First: the store can hang.
        local?.removeItem(LEGACY_DEVICE_TOKEN_KEY);
      } finally {
        await storage.clearSession();
      }
    },
  };
}

const localStorageOrNull = (): Storage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

export function signOutOfBrowser(): Promise<void> {
  return signOut({
    fetch: (input, init) => window.fetch(input, init),
    navigate: (url) => window.location.assign(url),
    device: deviceSessionOf(getPlatformStorage(), localStorageOrNull()),
    unregisterPush: () => unregisterPushToken(getBrowserApiClient()),
  });
}
