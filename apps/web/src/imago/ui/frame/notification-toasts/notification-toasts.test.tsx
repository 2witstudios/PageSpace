// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { SWRConfig } from 'swr';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { fakeRealtime } from '@/imago/ui/test-support/fake-realtime';

const spies = vi.hoisted(() => ({
  push: vi.fn(),
  read: vi.fn(async (_id: string) => undefined),
  preference: { level: 'all', isSaved: true },
  pathname: '/d1/files',
}));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ push: spies.push }), usePathname: () => spies.pathname }));
vi.mock('@/imago/retained/hooks/useToastPreferences', () => ({ useToastPreferences: () => spies.preference }));
vi.mock('@/imago/retained/stores/useNotificationStore', () => {
  const state = () => ({ handleNotificationRead: spies.read, notifications: [] });
  return { useNotificationStore: Object.assign((select: (value: ReturnType<typeof state>) => unknown) => select(state()), { getState: state }) };
});

import { isOnScreen, NotificationToasts } from './notification-toasts';

const mention = { id: 'n1', type: 'MENTION', title: 'You were mentioned', message: 'in Roadmap', pageId: 'p1', driveId: 'd1', isRead: false, createdAt: new Date() };
const message = { ...mention, id: 'n2', type: 'NEW_DIRECT_MESSAGE', title: 'New message from Ben', message: 'Lunch?', pageId: null, driveId: null, metadata: { conversationId: 'c1' } };

const arrive = async (...notifications: object[]) => {
  const rt = fakeRealtime();
  render(<SWRConfig value={{ provider: () => new Map() }}><RealtimeProvider client={rt.client}><NotificationToasts /><Toaster /></RealtimeProvider></SWRConfig>);
  for (const notification of notifications) await act(async () => { rt.emit('notification:new', notification); });
};
const cards = () => screen.queryAllByTestId('notification-toast').map((card) => card.querySelectorAll('p')[1]?.textContent);

beforeEach(() => {
  spies.preference = { level: 'all', isSaved: true };
  spies.pathname = '/d1/files';
});
afterEach(async () => {
  act(() => void toast.dismiss());
  cleanup();
  vi.clearAllMocks();
});

describe('NotificationToasts (IMX-4.13)', () => {
  test('one arrives', async () => {
    await arrive(mention);
    await waitFor(() => screen.getByTestId('notification-toast'));
    assert({ given: 'a mention while Imago is open', should: 'show its card', actual: cards(), expected: ['in Roadmap'] });
  });

  test('clicking the card', async () => {
    await arrive(mention);
    fireEvent.click(await screen.findByTestId('notification-toast-select'));
    await waitFor(() => { if (cards().length > 0) throw new Error('still shown'); });
    assert({
      given: 'a click on the card',
      should: 'mark it read, open its Imago screen and close the card',
      actual: [spies.read.mock.calls, spies.push.mock.calls, cards()],
      expected: [[['n1']], [['/p/p1']], []],
    });
  });

  test('clicking a wallet alert', async () => {
    await arrive({ ...mention, type: 'WALLET_CAP_ALERT', pageId: null, metadata: { walletId: 'w1' } });
    fireEvent.click(await screen.findByTestId('notification-toast-select'));
    assert({ given: 'a click on a spending-cap card', should: 'open that wallet, as the bell does', actual: spies.push.mock.calls, expected: [['/d1/settings/wallet']] });
  });

  test('dismissing the card', async () => {
    await arrive(mention);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss notification' }));
    await waitFor(() => { if (cards().length > 0) throw new Error('still shown'); });
    assert({ given: 'the card dismissed', should: 'leave it unread and go nowhere', actual: [spies.read.mock.calls.length, spies.push.mock.calls.length], expected: [0, 0] });
  });

  test('a second message in the same conversation', async () => {
    await arrive(message, { ...message, message: 'Or one?' });
    await waitFor(() => { if (cards()[0] !== 'Or one?') throw new Error('not updated'); });
    assert({ given: 'the same notification updated', should: 'update the one card', actual: cards(), expected: ['Or one?'] });
  });

  test.each([
    ['the setting is Off', mention, () => { spies.preference = { level: 'off', isSaved: true }; }],
    ['the setting is Mentions & DMs and a page was shared', { ...mention, type: 'PAGE_SHARED' }, () => { spies.preference = { level: 'mentions', isSaved: true }; }],
    ['the saved setting is not known yet', mention, () => { spies.preference = { level: 'all', isSaved: false }; }],
    ['the page is already open', mention, () => { spies.pathname = '/d1/files/p1'; }],
    ['the conversation is already open', message, () => { spies.pathname = '/dm/c1'; }],
  ])('silent when %s', async (given, notification, arrange) => {
    arrange();
    await arrive(notification);
    assert({ given, should: 'show no card', actual: cards(), expected: [] });
  });
});

describe('isOnScreen', () => {
  test.each([
    ['another page of the drive', '/p/p1', '/d1/files/p2', false],
    ['the page as a task list', '/p/p1', '/d1/tasks/p1', true],
    ['the drive itself', '/d1', '/d1', true],
    ['a page of the drive, for a link to the drive', '/d1', '/d1/files/p1', false],
    ['the agent page, for one message of its chat', '/p/a1?conversationId=c1&messageId=m1', '/d1/files/a1', false],
  ])('%s', (given, href, pathname, expected) => {
    assert({ given, should: `be ${expected}`, actual: isOnScreen(href, pathname), expected });
  });
});
