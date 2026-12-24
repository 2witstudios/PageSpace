// @vitest-environment jsdom
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';
import { useNotificationStore } from '@/imago/retained/stores/useNotificationStore';
import type { StoredNotification } from '@/imago/retained/lib/notifications/notification-groups';
import { NotificationBell } from './notification-bell';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const patch = vi.hoisted(() => vi.fn());
const del = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth, patch, del }));
vi.mock('sonner', () => ({ toast: { error: toastError } }));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ push }) }));

const note = (id: string, type: string, extra: Partial<StoredNotification> = {}): StoredNotification => ({
  id,
  userId: 'u1',
  type,
  title: `title ${id}`,
  message: `message ${id}`,
  isRead: false,
  createdAt: new Date(),
  metadata: {},
  ...extra,
});

let served: StoredNotification[] = [];

const settle = (check: () => void): Promise<void> => act(() => vi.waitFor(check, { timeout: 1000, interval: 5 }));

const badgeOf = (html: string): string | null => /aria-hidden="true"[^>]*>(\d+|99\+)<\/span>/.exec(html)?.[1] ?? null;

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  served = [];
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async () =>
    Response.json({ notifications: served, unreadCount: served.filter((n) => !n.isRead).length }),
  );
  patch.mockReset().mockResolvedValue({});
  del.mockReset().mockResolvedValue({});
  push.mockReset();
  toastError.mockReset();
  useNotificationStore.setState({ notifications: [], unreadCount: 0, isLoading: false, hasHydrated: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  unmountAll();
});

describe('NotificationBell', () => {
  test('the tile’s name and badge follow the unread count', () => {
    const quiet = renderToStaticMarkup(<NotificationBell count={0} current={false} />);
    const loud = renderToStaticMarkup(<NotificationBell count={3} current={false} />);
    const many = renderToStaticMarkup(<NotificationBell count={150} current={false} />);
    assert({
      given: 'no unread notifications, then three, then 150',
      should: 'name the bell plainly, then with the count, and cap the badge at 99+',
      actual: [
        quiet.includes('aria-label="Notifications"'),
        badgeOf(quiet),
        loud.includes('aria-label="Notifications, 3 unread"'),
        badgeOf(loud),
        badgeOf(many),
      ],
      expected: [true, null, true, '3', '99+'],
    });
  });

  test('the notifications page open', () => {
    const html = renderToStaticMarkup(<NotificationBell count={0} current />);
    assert({
      given: 'the notifications page is the current stage',
      should: 'mark the bell as the current page',
      actual: html.includes('aria-current="page"'),
      expected: true,
    });
  });

  test('pressing the bell opens the popover, grouped and with Mark all as read', async () => {
    served = [note('m1', 'MENTION'), note('t1', 'TASK_ASSIGNED', { createdAt: new Date(Date.now() - 3 * 86_400_000) })];
    const container = mount(<NotificationBell count={2} current={false} />);
    act(() => {
      (container.querySelector('[aria-label="Notifications, 2 unread"]') as HTMLElement).click();
    });
    await settle(() => {
      if (!document.querySelector('[role=dialog][aria-label=Notifications] [aria-label="Today"]')) throw new Error('not open');
    });
    const dialog = document.querySelector('[role=dialog][aria-label=Notifications]') as HTMLElement;
    assert({
      given: 'the bell pressed with two unread notifications',
      should: 'open the Notifications popover grouped Today and Older, with Mark all as read and View all notifications',
      actual: [
        [...dialog.querySelectorAll('section')].map((section) => section.getAttribute('aria-label')),
        [...dialog.querySelectorAll('button')].some((button) => button.textContent === 'Mark all as read'),
        dialog.querySelector('a[href="/notifications"]')?.textContent,
        dialog.querySelector('a[href="/account/notifications"]')?.getAttribute('aria-label'),
      ],
      expected: [['Today', 'Older'], true, 'View all notifications', 'Notification settings'],
    });
  });

  test('Mark all as read clears the dots and the button', async () => {
    served = [note('m1', 'MENTION')];
    const container = mount(<NotificationBell count={1} current={false} />);
    act(() => {
      (container.querySelector('[aria-label="Notifications, 1 unread"]') as HTMLElement).click();
    });
    await settle(() => {
      if (!document.querySelector('[role=dialog] [aria-label="Unread"]')) throw new Error('not open');
    });
    const dialog = document.querySelector('[role=dialog][aria-label=Notifications]') as HTMLElement;
    act(() => {
      ([...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Mark all as read') as HTMLElement).click();
    });
    await settle(() => {
      if (patch.mock.calls.length === 0) throw new Error('not patched');
    });
    assert({
      given: 'Mark all as read pressed in the popover',
      should: 'PATCH read-all, then clear the unread dot and hide the button',
      actual: [
        patch.mock.calls[0]?.[0],
        dialog.querySelectorAll('[aria-label="Unread"]').length,
        [...dialog.querySelectorAll('button')].some((button) => button.textContent === 'Mark all as read'),
      ],
      expected: ['/api/notifications/read-all', 0, false],
    });
  });

  /** The open popover, once it lists what the server sent. */
  const openBell = async (): Promise<HTMLElement> => {
    const container = mount(<NotificationBell count={served.length} current={false} />);
    act(() => (container.querySelector('[aria-label^="Notifications"]') as HTMLElement).click());
    await settle(() => {
      if (!document.querySelector('[role=dialog] [aria-label="Today"]')) throw new Error('not open');
    });
    return document.querySelector('[role=dialog][aria-label=Notifications]') as HTMLElement;
  };
  const button = (dialog: HTMLElement, name: string) =>
    [...dialog.querySelectorAll<HTMLElement>('button')].find((element) => (element.getAttribute('aria-label') ?? element.textContent) === name);

  test('lists every notification the badge counts', async () => {
    served = [
      note('w1', 'WALLET_CAP_ALERT', { title: 'A spending cap is at 80%' }),
      note('s1', 'AUTOMATION_SKIPPED', { title: 'An automation was skipped' }),
    ];
    const dialog = await openBell();
    assert({
      given: 'only a wallet cap alert and a skipped automation, both unread',
      should: 'list both and offer Mark all as read, so the badge can be cleared',
      actual: [dialog.querySelectorAll('article').length, button(dialog, 'Mark all as read') !== undefined],
      expected: [2, true],
    });
  });

  test('dismissing a row', async () => {
    served = [note('m1', 'MENTION')];
    const dialog = await openBell();
    act(() => button(dialog, 'Dismiss notification')?.click());
    await settle(() => {
      if (dialog.querySelector('article')) throw new Error('still listed');
    });
    assert({ given: 'a row dismissed in the bell', should: 'delete it', actual: del.mock.calls.map(([url]) => url), expected: ['/api/notifications/m1'] });
  });

  test('dismissing a row that fails', async () => {
    served = [note('m1', 'MENTION')];
    del.mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dialog = await openBell();
    act(() => button(dialog, 'Dismiss notification')?.click());
    await settle(() => {
      if (toastError.mock.calls.length === 0) throw new Error('nothing said');
    });
    assert({
      given: 'a row dismissed while the server cannot be reached',
      should: 'say so and keep the row',
      actual: [toastError.mock.calls, dialog.querySelectorAll('article').length],
      expected: [[['Failed to dismiss the notification. Please try again.']], 1],
    });
  });

  test('accepting a request that fails', async () => {
    served = [note('r1', 'CONNECTION_REQUEST', { metadata: { connectionId: 'c1', senderId: 's1' } })];
    patch.mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dialog = await openBell();
    act(() => button(dialog, 'Accept')?.click());
    await settle(() => {
      if (toastError.mock.calls.length === 0) throw new Error('nothing said');
    });
    assert({
      given: 'Accept pressed while the server cannot be reached',
      should: 'say so and leave the choice open',
      actual: [toastError.mock.calls, button(dialog, 'Accept') !== undefined],
      expected: [[['Failed to accept connection request. Please try again.']], true],
    });
  });

  test('a notification from an agent account', async () => {
    served = [note('m1', 'MENTION', { triggeredByUser: { id: 'a1', name: 'PageSpace Support', email: 'a@example.com', accountType: 'agent' } })];
    const dialog = await openBell();
    assert({
      given: 'a mention by an agent account, which picks its own name',
      should: 'mark it as an agent',
      actual: dialog.querySelector('[aria-label="AI agent account"]') !== null,
      expected: true,
    });
  });
});
