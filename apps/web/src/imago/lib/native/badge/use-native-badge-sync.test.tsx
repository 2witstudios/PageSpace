// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { act, cleanup, render } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { NOTIFICATION_COUNT } from '@/imago/ui/frame/rail/notification-count';

const spies = vi.hoisted(() => ({
  set: vi.fn(async (_options: { count: number }) => undefined),
  checkPermissions: vi.fn(async () => ({ display: 'granted' })),
  capacitor: { platform: 'ios', capabilities: { badge: true }, isReady: true },
  count: { value: 4 as number | null | 'fails' },
  fetches: 0,
}));

vi.mock('@capawesome/capacitor-badge', () => ({ Badge: { set: spies.set, checkPermissions: spies.checkPermissions } }));
vi.mock('@/hooks/useCapacitor', () => ({ useCapacitor: () => spies.capacitor }));
// Resume through the web visibilitychange path: jsdom has no Capacitor bridge to fire appStateChange.
vi.mock('@/lib/capacitor-bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/capacitor-bridge')>()),
  isCapacitorApp: () => false,
}));
vi.mock('@/imago/realtime/realtime-provider', () => ({ useSocketEvent: () => undefined }));

import { useNativeBadgeSync } from './use-native-badge-sync';

/** The count endpoint: pending (never answers) while count.value is null. */
const fetcher = (key: string) => {
  if (key !== NOTIFICATION_COUNT) throw new Error(`unexpected ${key}`);
  spies.fetches += 1;
  const value = spies.count.value;
  if (value === 'fails') return Promise.reject(new Error('unavailable'));
  return value === null ? new Promise(() => undefined) : Promise.resolve({ count: value });
};

function Probe() {
  useNativeBadgeSync();
  return null;
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });

const mount = async () => {
  render(
    <SWRConfig value={{ provider: () => new Map(), fetcher, dedupingInterval: 0 }}>
      <Probe />
    </SWRConfig>,
  );
  await settle();
};

const counts = () => spies.set.mock.calls.map(([options]) => options.count);

beforeEach(() => {
  spies.capacitor = { platform: 'ios', capabilities: { badge: true }, isReady: true };
  spies.count.value = 4;
  spies.fetches = 0;
  spies.checkPermissions.mockResolvedValue({ display: 'granted' });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('useNativeBadgeSync in Imago', () => {
  test('the app icon shows the bell’s unread count', async () => {
    await mount();
    assert({
      given: 'the iOS app with 4 unread notifications (the rail bell’s count)',
      should: 'set the app-icon badge to 4',
      actual: counts(),
      expected: [4],
    });
  });

  test('nothing is written before the count loads', async () => {
    spies.count.value = null;
    await mount();
    assert({
      given: 'a count still loading on a cold launch',
      should: 'leave the badge alone rather than zero it with a default',
      actual: counts(),
      expected: [],
    });
  });

  test('iOS: never the first permission request', async () => {
    spies.checkPermissions.mockResolvedValue({ display: 'prompt' });
    await mount();
    assert({
      given: 'iOS before the push flow has asked for notification permission',
      should: 'not call Badge.set (which would request a badge-only authorization and cap alerts forever)',
      actual: counts(),
      expected: [],
    });
  });

  test('Android writes without the iOS gate', async () => {
    spies.capacitor = { platform: 'android', capabilities: { badge: true }, isReady: true };
    await mount();
    assert({
      given: 'the Android app',
      should: 'set the badge without asking for badge permission first',
      actual: [counts(), spies.checkPermissions.mock.calls.length],
      expected: [[4], 0],
    });
  });

  test('the web has no badge', async () => {
    spies.capacitor = { platform: 'web', capabilities: { badge: false }, isReady: true };
    await mount();
    assert({
      given: 'a browser',
      should: 'never touch the badge plugin',
      actual: counts(),
      expected: [],
    });
  });

  test('a broken plugin never breaks the app', async () => {
    spies.set.mockRejectedValueOnce(new Error('no plugin'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await mount();
    assert({
      given: 'Badge.set rejecting',
      should: 'log it and carry on',
      actual: error.mock.calls.length > 0,
      expected: true,
    });
    error.mockRestore();
  });

  test('a resume refetches the count and re-projects it', async () => {
    await mount();
    const before = spies.fetches;
    spies.count.value = 1;
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await settle();
    assert({
      given: 'the app coming back after the count changed on the server (and a silent push may have set a stale badge)',
      should: 'refetch the count and write it to the badge again',
      actual: [spies.fetches > before, counts().at(-1)],
      expected: [true, 1],
    });
  });

  test('a resume whose read fails leaves the badge alone', async () => {
    spies.count.value = 'fails';
    await mount();
    const before = spies.fetches;
    for (const value of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { value, configurable: true });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    }
    await settle();
    assert({
      given: 'the app coming back when the count has never loaded and still cannot be read',
      should: 'ask again and not write a 0',
      actual: [spies.fetches > before, counts()],
      expected: [true, []],
    });
  });
});
