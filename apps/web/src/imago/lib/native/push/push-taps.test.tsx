// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { act, cleanup, render } from '@testing-library/react';
import useSWR, { SWRConfig } from 'swr';
import { NOTIFICATION_COUNT } from '@/imago/ui/frame/rail/notification-count';

const spies = vi.hoisted(() => ({
  push: vi.fn(),
  read: vi.fn(async (_id: string) => undefined),
  assign: vi.fn(),
  fetcher: vi.fn(async (_key: string) => ({ count: 3 })),
  native: new Map<string, (action: unknown) => void>(),
}));

vi.mock('@/hooks/useCapacitor', () => ({ useCapacitor: () => ({ isReady: true, capabilities: { push: true } }) }));
vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener: async (event: string, handler: (action: unknown) => void) => {
      spies.native.set(event, handler);
      return { remove: () => spies.native.delete(event) };
    },
  },
}));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ push: spies.push }) }));
vi.mock('@/imago/retained/stores/useNotificationStore', () => ({
  useNotificationStore: (select: (state: { handleNotificationRead: typeof spies.read }) => unknown) =>
    select({ handleNotificationRead: spies.read }),
}));

import { PushTapHandler } from './push-taps';

/** The rail's unread count, as mounted beside the handler in the app. */
function CountProbe() {
  useSWR(NOTIFICATION_COUNT);
  return null;
}

const countFetches = () => spies.fetcher.mock.calls.filter(([key]) => key === NOTIFICATION_COUNT).length;

const tap = async (data: Record<string, unknown>) => {
  await act(async () => {
    window.dispatchEvent(new CustomEvent('push:action', { detail: { actionId: 'tap', notification: { id: 'n', data } } }));
    await Promise.resolve();
  });
};

beforeEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: { assign: spies.assign } });
  render(
    <SWRConfig value={{ provider: () => new Map(), fetcher: spies.fetcher, dedupingInterval: 0 }}>
      <PushTapHandler />
      <CountProbe />
    </SWRConfig>,
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('PushTapHandler', () => {
  test('a tap opens the Imago screen and marks the notification read', async () => {
    await tap({ type: 'NEW_DIRECT_MESSAGE', conversationId: 'c1', notificationId: 'n1' });
    assert({
      given: 'a tap on a direct-message push',
      should: 'mark it read and open the conversation through Imago’s router (/imago/dm/c1), not classic’s /dashboard',
      actual: [spies.read.mock.calls, spies.push.mock.calls, spies.assign.mock.calls.length],
      expected: [[['n1']], [['/dm/c1']], 0],
    });
  });

  test('the bell’s count follows the read', async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const before = countFetches();
    await tap({ type: 'MENTION', pageId: 'p1', notificationId: 'n2' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert({
      given: 'a tap that marks a notification read',
      should: 'refetch the unread count the bell and the app badge show',
      actual: countFetches() > before,
      expected: true,
    });
  });

  test('a tap reported by the phone', async () => {
    await vi.waitUntil(() => spies.native.has('pushNotificationActionPerformed'));
    await act(async () => {
      spies.native.get('pushNotificationActionPerformed')?.({ actionId: 'tap', notification: { id: 'n', data: { type: 'NEW_DIRECT_MESSAGE', conversationId: 'c1' } } });
    });
    const opened = spies.push.mock.calls.slice();
    cleanup();
    assert({
      given: 'the native tap event, with nothing else mounted to listen for it',
      should: 'open its screen, and stop listening when it unmounts',
      actual: [opened, spies.native.size],
      expected: [[['/dm/c1']], 0],
    });
  });

  test('a destination outside Imago', async () => {
    await tap({ type: 'TOS_PRIVACY_UPDATED', documentUrl: '/terms' });
    assert({
      given: 'a tap on a terms update, whose document is outside Imago',
      should: 'leave Imago with a full navigation instead of pushing a route Imago does not have',
      actual: [spies.assign.mock.calls, spies.push.mock.calls.length],
      expected: [[['/terms']], 0],
    });
  });

  test('a push with nothing to open', async () => {
    await tap({});
    assert({
      given: 'a tap on a push without a type or notification id',
      should: 'do nothing',
      actual: [spies.read.mock.calls.length, spies.push.mock.calls.length, spies.assign.mock.calls.length],
      expected: [0, 0, 0],
    });
  });
});
