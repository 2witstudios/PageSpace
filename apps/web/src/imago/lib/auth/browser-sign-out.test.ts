import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import type { PlatformStorage, StoredSession } from '@/lib/auth/platform-storage';
import { deviceSessionOf } from './browser-sign-out';

const fakeStorage = (platform: PlatformStorage['platform'], stored: StoredSession | null, log: string[]): PlatformStorage => ({
  platform,
  getSessionToken: async () => stored?.sessionToken ?? null,
  getStoredSession: async () => stored,
  storeSession: async () => {},
  clearSession: async () => {
    log.push('clear-store');
  },
  getDeviceId: async () => 'dev-x',
  getDeviceInfo: async () => ({ deviceId: 'dev-x', userAgent: 'ua' }),
  usesBearer: () => platform !== 'web',
});

const recordingLocal = (log: string[]) => ({
  removeItem: (key: string) => {
    log.push(`remove:${key}`);
  },
});

describe('deviceSessionOf()', () => {
  test('an iOS Keychain session', async () => {
    const log: string[] = [];
    const device = deviceSessionOf(
      fakeStorage('ios', { sessionToken: 'ps_sess', csrfToken: null, deviceId: 'dev-1', deviceToken: 'dt-1' }, log),
      recordingLocal(log),
    );

    assert({
      given: 'a Keychain holding a session',
      should: 'offer its device token and id, and the platform, for revocation',
      actual: { platform: device.platform, read: await device.read() },
      expected: { platform: 'ios', read: { deviceToken: 'dt-1', deviceId: 'dev-1' } },
    });

    await device.clear();
    assert({
      given: 'clearing it',
      should: "clear the Keychain and web's legacy device-token key, as classic's logout does",
      actual: log,
      expected: ['remove:deviceToken', 'clear-store'],
    });
  });

  test('Desktop', async () => {
    const log: string[] = [];
    const storage = { ...fakeStorage('desktop', null, log), signingOut: async () => { log.push('signing-out'); } };
    await deviceSessionOf(storage, null).signingOut?.();
    assert({
      given: 'a store that can be told that a sign-out begins',
      should: 'pass it on',
      actual: log,
      expected: ['signing-out'],
    });
  });

  test('a browser with nothing stored', async () => {
    const device = deviceSessionOf(fakeStorage('web', null, []), null);

    assert({
      given: 'a browser that holds no device token',
      should: 'read as no credentials',
      actual: { platform: device.platform, read: await device.read() },
      expected: { platform: 'web', read: null },
    });
  });

  test('a web session with no device id', async () => {
    const device = deviceSessionOf(
      fakeStorage('web', { sessionToken: '', csrfToken: null, deviceId: '', deviceToken: 'dt-web' }, []),
      null,
    );

    assert({
      given: 'a localStorage device token with no device id',
      should: 'send the token and no empty id',
      actual: await device.read(),
      expected: { deviceToken: 'dt-web', deviceId: null },
    });
  });

  test('a store that fails to clear', async () => {
    const log: string[] = [];
    const storage = fakeStorage('ios', null, log);
    const device = deviceSessionOf(
      { ...storage, clearSession: () => Promise.reject(new Error('keychain')) },
      recordingLocal(log),
    );
    const rejected = await device.clear().then(() => false, () => true);

    assert({
      given: 'a Keychain clear that throws',
      should: 'still clear the legacy key, and report the failure',
      actual: { log, rejected },
      expected: { log: ['remove:deviceToken'], rejected: true },
    });
  });
});
