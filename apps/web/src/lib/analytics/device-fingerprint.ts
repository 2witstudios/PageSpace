import { createId } from '@paralleldrive/cuid2';

const STORAGE_KEY = 'browser_device_id';
/** An older key, still read by the storage adapters. */
const LEGACY_STORAGE_KEY = 'deviceId';

/** For a browser that cannot store its id: the same one for as long as the page lives. */
let unstoredDeviceId: string | null = null;

/** Go on under the id the server answered with a device token: a refresh must name the one the token is bound to. */
export function keepDeviceId(deviceId: string | undefined): void {
  if (deviceId) localStorage.setItem(STORAGE_KEY, deviceId);
}

/**
 * Get or create the id of this browser.
 *
 * A new one is random, so two browser profiles on one machine never share it. One stored before is kept, whatever it
 * looks like: device tokens are bound to it, and a refresh that names another id is refused.
 */
export function getOrCreateDeviceId(): string {
  if (typeof window === 'undefined') {
    return 'server-side-render';
  }

  try {
    const existing = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
    if (existing) return existing;
  } catch (error) {
    // localStorage might be unavailable (private browsing, etc.)
    console.warn('Failed to access localStorage for device ID:', error);
  }

  const deviceId = unstoredDeviceId ?? createId();
  try {
    localStorage.setItem(STORAGE_KEY, deviceId);
    unstoredDeviceId = null;
  } catch (error) {
    unstoredDeviceId = deviceId;
    console.warn('Failed to store device ID in localStorage:', error);
  }

  return deviceId;
}

/**
 * Get browser/device name for display
 */
export function getDeviceName(): string {
  if (typeof window === 'undefined') {
    return 'Server';
  }

  const ua = navigator.userAgent;

  // Detect browser
  let browser = 'Unknown Browser';
  if (ua.includes('Firefox/')) {
    browser = 'Firefox';
  } else if (ua.includes('Edg/')) {
    browser = 'Edge';
  } else if (ua.includes('Chrome/') && !ua.includes('Edg/')) {
    browser = 'Chrome';
  } else if (ua.includes('Safari/') && !ua.includes('Chrome/')) {
    browser = 'Safari';
  }

  // Detect OS
  let os = 'Unknown OS';
  if (ua.includes('Win')) {
    os = 'Windows';
  } else if (ua.includes('Mac')) {
    os = 'macOS';
  } else if (ua.includes('Linux')) {
    os = 'Linux';
  } else if (ua.includes('Android')) {
    os = 'Android';
  } else if (ua.includes('iOS') || ua.includes('iPhone') || ua.includes('iPad')) {
    os = 'iOS';
  }

  return `${browser} on ${os}`;
}
