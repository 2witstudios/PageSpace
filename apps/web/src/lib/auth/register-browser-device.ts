import { getDeviceName, getOrCreateDeviceId, keepDeviceId } from '@/lib/analytics';
import { post } from './auth-fetch';
import { withDeviceTokenLock } from './device-token-lock';

/**
 * Has the server make a device token for this browser, when it holds none, so its session can be recovered.
 *
 * A magic link signs in without knowing the device. So right after a sign-in a browser that holds a token asks as
 * well: the token stays, and the new session learns its device.
 */
export async function registerBrowserDevice({ hasJustSignedIn, isStillWanted = () => true }: {
  hasJustSignedIn: boolean;
  /** Asked before the answer is stored: the person may have signed out meanwhile. */
  isStillWanted?: () => boolean;
}): Promise<void> {
  // Skip for Capacitor apps — they handle device tokens via platform-specific mechanisms
  const { isCapacitorApp } = await import('@/lib/capacitor-bridge');
  if (isCapacitorApp()) return;

  await withDeviceTokenLock('register', async () => {
    // Read in turn: another tab may have registered while this one waited.
    const held = localStorage.getItem('deviceToken');
    if ((held && !hasJustSignedIn) || !isStillWanted()) return;

    const data = await post<{ deviceToken?: string; deviceId?: string }>('/api/auth/device/register', {
      deviceId: getOrCreateDeviceId(),
      deviceName: getDeviceName(),
    });
    // Not over one that was stored meanwhile.
    if (!data?.deviceToken || !isStillWanted() || localStorage.getItem('deviceToken') !== held) return;
    localStorage.setItem('deviceToken', data.deviceToken);
    keepDeviceId(data.deviceId);
  });
}
