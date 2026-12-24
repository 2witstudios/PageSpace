// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, render } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { fakeRealtime } from '@/imago/ui/test-support/fake-realtime';

const spies = vi.hoisted(() => ({
  push: vi.fn(),
  read: vi.fn(async (_id: string) => undefined),
  assign: vi.fn(),
  preference: { level: 'all', isSaved: true },
  stored: [] as { id: string; isRead: boolean }[],
}));
const dismissed = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { dismiss: dismissed } }));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ push: spies.push }) }));
vi.mock('@/imago/retained/hooks/useToastPreferences', () => ({ useToastPreferences: () => spies.preference }));
vi.mock('@/imago/retained/stores/useNotificationStore', () => {
  const state = () => ({ handleNotificationRead: spies.read, notifications: spies.stored });
  return { useNotificationStore: Object.assign((select: (value: ReturnType<typeof state>) => unknown) => select(state()), { getState: state }) };
});

import { DesktopNotifications } from './desktop-notifications';

class FakeNotification {
  static permission = 'granted';
  static shown: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(readonly title: string, readonly options: NotificationOptions) {
    FakeNotification.shown.push(this);
  }
}

const mention = { id: 'n1', type: 'MENTION', title: 'You were mentioned', message: 'in Roadmap', pageId: 'p1', driveId: 'd1', isRead: false, createdAt: new Date() };

const arrive = async (notification: object, wrap: (children: ReactNode) => ReactNode = (children) => children) => {
  const rt = fakeRealtime();
  render(<SWRConfig value={{ provider: () => new Map() }}><RealtimeProvider client={rt.client}>{wrap(<DesktopNotifications />)}</RealtimeProvider></SWRConfig>);
  await act(async () => { rt.emit('notification:new', notification); });
  return FakeNotification.shown;
};

beforeEach(() => {
  FakeNotification.shown = [];
  FakeNotification.permission = 'granted';
  spies.preference = { level: 'all', isSaved: true };
  spies.stored = [];
  vi.stubGlobal('Notification', FakeNotification);
  Object.defineProperty(window, 'electron', { configurable: true, value: { isDesktop: true } });
  Object.defineProperty(window, 'location', { configurable: true, value: { assign: spies.assign } });
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  vi.spyOn(window, 'focus').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'electron');
});

describe('DesktopNotifications (IMX-2.1)', () => {
  test('the window is in the background', async () => {
    const [banner] = await arrive(mention);
    assert({
      given: 'a mention while the desktop window is unfocused',
      should: 'raise a native banner',
      actual: [banner?.title, banner?.options],
      expected: ['You were mentioned', { body: 'in Roadmap', tag: 'n1' }],
    });
  });

  test('clicking it', async () => {
    const [banner] = await arrive(mention);
    await act(async () => banner?.onclick?.());
    assert({
      given: 'a click on the banner',
      should: 'mark it read and open the Imago screen, not classic’s /dashboard',
      actual: [spies.read.mock.calls, spies.push.mock.calls, spies.assign.mock.calls.length],
      expected: [[['n1']], [['/p/p1']], 0],
    });
  });

  test('clicking it while its card shows', async () => {
    const [banner] = await arrive(mention);
    await act(async () => banner?.onclick?.());
    assert({ given: 'a click on the banner', should: 'close the in-app card for the same notification', actual: dismissed.mock.calls, expected: [['n1']] });
  });

  test('clicking one already read in the bell', async () => {
    spies.stored = [{ id: 'n1', isRead: true }];
    const [banner] = await arrive(mention);
    await act(async () => banner?.onclick?.());
    assert({ given: 'a notification read elsewhere since', should: 'not mark it again', actual: spies.read.mock.calls.length, expected: 0 });
  });

  test('destinations the bell has no screen for', async () => {
    const [request] = await arrive({ ...mention, type: 'CONNECTION_REQUEST', pageId: null, driveId: null });
    await act(async () => request?.onclick?.());
    cleanup();
    FakeNotification.shown = [];
    const [agent] = await arrive({ ...mention, type: 'AGENT_MESSAGE', pageId: null, driveId: null, metadata: { conversationId: 'c9' } });
    await act(async () => agent?.onclick?.());
    assert({
      given: 'a connection request, then a Global Assistant message',
      should: 'open Connections, then that conversation, never leaving Imago',
      actual: [spies.push.mock.calls, spies.assign.mock.calls],
      expected: [[['/account/connections'], ['/c/c9']], []],
    });
  });

  test.each([
    ['the window has focus', () => void vi.spyOn(document, 'hasFocus').mockReturnValue(true)],
    ['notifications are off', () => { spies.preference = { level: 'off', isSaved: true }; }],
    ['the saved level is not known (loading, or its read failed)', () => { spies.preference = { level: 'all', isSaved: false }; }],
    ['permission is not granted', () => { FakeNotification.permission = 'denied'; }],
    ['it is a browser', () => void Reflect.deleteProperty(window, 'electron')],
  ])('silent when %s', async (given, arrange) => {
    arrange();
    const shown = await arrive(mention);
    assert({ given, should: 'raise no banner', actual: shown.length, expected: 0 });
  });
});
