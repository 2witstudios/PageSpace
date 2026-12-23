// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { Socket } from 'socket.io-client';
import { Toaster, toast } from 'sonner';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { useNotificationFeed } from '@/imago/retained/components/notifications/use-notification-feed';
import { useNotificationStore } from '@/imago/retained/stores/useNotificationStore';
import { useSocketStore } from '@/imago/retained/stores/useSocketStore';
import { fakeRealtime } from '@/imago/ui/test-support/fake-realtime';

vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/d1/files' }));
vi.mock('@/imago/retained/hooks/useToastPreferences', () => ({ useToastPreferences: () => ({ level: 'all', isSaved: true }) }));
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: async () => new Response(JSON.stringify({ notifications: [], unreadCount: 0 })), patch: vi.fn(), del: vi.fn(),
}));

import { NotificationToasts } from './notification-toasts';

const mention = (id: string, message: string) => ({ id, type: 'MENTION', title: 'You were mentioned', message, pageId: 'p1', driveId: 'd1', isRead: false, createdAt: new Date() });

/** What the bell's list and the notifications page both mount. */
function Feed() {
  useNotificationFeed();
  return null;
}

afterEach(() => {
  act(() => void toast.dismiss());
  cleanup();
});

describe('NotificationToasts beside the bell (IMX-4.13)', () => {
  test('the bell opened and closed', async () => {
    const rt = fakeRealtime();
    useSocketStore.setState({ socket: rt.client.socket() as Socket, connectionStatus: 'connected' });
    const app = (bellOpen: boolean) => <RealtimeProvider client={rt.client}><NotificationToasts /><Toaster />{bellOpen && <Feed />}</RealtimeProvider>;
    const { rerender } = render(app(true));
    // The list's first load would replace what arrives before it.
    await waitFor(() => { if (!useNotificationStore.getState().hasHydrated) throw new Error('not loaded'); });
    await act(async () => { rt.emit('notification:new', mention('n1', 'while open')); });
    const listed = () => useNotificationStore.getState().notifications.map((notification) => notification.id);
    const whileOpen = listed();
    rerender(app(false));
    await act(async () => { rt.emit('notification:new', mention('n2', 'after closing')); });
    await screen.findAllByTestId('notification-toast');
    assert({
      given: 'a mention while the bell is open, then one after it closes',
      should: 'show a card for both, and stop filling the closed list',
      actual: [screen.queryByText('while open') !== null, screen.queryByText('after closing') !== null, whileOpen, listed()],
      expected: [true, true, ['n1'], ['n1']],
    });
  });
});
