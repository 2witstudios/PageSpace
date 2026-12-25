// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '@/imago/api/errors';
import { ObjectMenu } from '../../components/object-menu/object-menu';
import type { MessageRowView } from '../messages-pane/messages-pane.render';

const state = vi.hoisted(() => ({
  client: { apiFetch: vi.fn(async () => ({})) },
  mutate: vi.fn(async () => undefined),
  push: vi.fn(),
  favorites: undefined as unknown,
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/imago/api/swr-provider', () => ({ useApiClient: () => state.client }));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ push: state.push }) }));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('swr', () => ({
  default: () => ({ data: state.favorites }),
  useSWRConfig: () => ({ mutate: state.mutate }),
}));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: unknown }) => children }));
vi.mock('@/imago/retained/components/moderation/UserSafetyMenu', () => ({
  UserSafetyDialogs: ({ dialog, displayName, onBlocked }: { dialog: string | null; displayName: string; onBlocked: () => void }) =>
    dialog === null ? null : (
      <div role="dialog" aria-label={`${dialog} ${displayName}`}>
        <button type="button" onClick={onBlocked}>
          Confirm
        </button>
      </div>
    ),
}));

import { useMessageMenu } from './message-menu';

const channel: MessageRowView = { id: 'c1', kind: 'channel', name: 'launch', href: '/d1/messages/c1', avatarUrl: null, unreadCount: 2, selected: false };
const dm: MessageRowView = { id: 'm1', kind: 'dm', name: 'Dana', href: '/dm/m1', avatarUrl: null, otherUserId: 'u2', unreadCount: 1, selected: true };

function Harness({ row }: { readonly row: MessageRowView }) {
  const { menuFor, dialogs } = useMessageMenu({ driveId: 'd1', selectedConversationId: 'm1' });
  return (
    <>
      <ObjectMenu label={`Actions for ${row.name}`} groups={menuFor(row)} />
      {dialogs}
    </>
  );
}

const choose = (row: MessageRowView, item: string) => {
  render(<Harness row={row} />);
  fireEvent.keyDown(screen.getByRole('button', { name: `Actions for ${row.name}` }), { key: 'Enter' });
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
};

afterEach(() => {
  cleanup();
  state.favorites = undefined;
  vi.clearAllMocks();
});

describe('useMessageMenu() (IMX-6.4)', () => {
  it('marks a channel read through its read route and refreshes the lists', async () => {
    choose(channel, 'Mark as read');
    await waitFor(() => expect(state.client.apiFetch).toHaveBeenCalledWith('/api/channels/c1/read', { method: 'POST', json: {} }));
    await waitFor(() => expect(state.mutate).toHaveBeenCalled());
  });

  it('marks a DM read through its conversation route', async () => {
    choose(dm, 'Mark as read');
    await waitFor(() => expect(state.client.apiFetch).toHaveBeenCalledWith('/api/messages/m1', { method: 'PATCH', json: {} }));
  });

  it('marks a read channel and a read DM unread, and refreshes the lists', async () => {
    choose({ ...channel, unreadCount: 0 }, 'Mark as unread');
    await waitFor(() => expect(state.client.apiFetch).toHaveBeenCalledWith('/api/channels/c1/unread', { method: 'POST', json: {} }));
    cleanup();
    choose({ ...dm, unreadCount: 0 }, 'Mark as unread');
    await waitFor(() => expect(state.client.apiFetch).toHaveBeenCalledWith('/api/messages/m1/unread', { method: 'POST', json: {} }));
    await waitFor(() => expect(state.mutate).toHaveBeenCalledTimes(2));
  });

  it.each([
    [new ApiError({ status: 409, code: null, message: 'nothing' }), 'There is nothing to mark as unread.'],
    [new Error('nope'), 'Could not mark it as unread.'],
  ])('says why marking unread did not work (%s)', async (error, notice) => {
    state.client.apiFetch.mockRejectedValueOnce(error);
    choose({ ...channel, unreadCount: 0 }, 'Mark as unread');
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith(notice));
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it('favorites a DM as a DM', async () => {
    choose(dm, 'Favorite');
    await waitFor(() =>
      expect(state.client.apiFetch).toHaveBeenCalledWith('/api/user/favorites', { method: 'POST', json: { itemType: 'dm', itemId: 'm1' } }),
    );
  });

  it('unfavorites a favorited DM by its favorite row', async () => {
    state.favorites = { favorites: [{ id: 'f2', itemType: 'dm', dm: { id: 'm1' } }] };
    state.client.apiFetch.mockResolvedValueOnce(state.favorites as object);
    choose(dm, 'Unfavorite');
    await waitFor(() => expect(state.client.apiFetch).toHaveBeenCalledWith('/api/user/favorites/f2', { method: 'DELETE' }));
  });

  it('favorites a channel as a page', async () => {
    choose(channel, 'Favorite');
    await waitFor(() =>
      expect(state.client.apiFetch).toHaveBeenCalledWith('/api/user/favorites', { method: 'POST', json: { itemType: 'page', itemId: 'c1' } }),
    );
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Added to favorites.'));
  });

  it('offers Unfavorite for a favorited channel', () => {
    state.favorites = { favorites: [{ id: 'f1', itemType: 'page', page: { id: 'c1', title: 'launch', type: 'CHANNEL', driveId: 'd1' } }] };
    render(<Harness row={channel} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for launch' }), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: 'Unfavorite' })).toBeTruthy();
  });

  it('says so when marking read fails', async () => {
    state.client.apiFetch.mockRejectedValueOnce(new Error('nope'));
    choose(channel, 'Mark as read');
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('Could not mark it as read.'));
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it('unfavorites a favorited channel', async () => {
    state.favorites = { favorites: [{ id: 'f1', itemType: 'page', page: { id: 'c1', title: 'launch', type: 'CHANNEL', driveId: 'd1' } }] };
    choose(channel, 'Unfavorite');
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Removed from favorites.'));
    expect(state.client.apiFetch).toHaveBeenCalled();
  });

  it('says so when favoriting fails', async () => {
    state.client.apiFetch.mockRejectedValueOnce(new Error('nope'));
    choose(channel, 'Favorite');
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('Error updating favorites.'));
  });

  it('stays on the page when a DM that is not open is blocked', async () => {
    choose({ ...dm, id: 'm2', selected: false }, 'Block Dana');
    const dialog = await screen.findByRole('dialog', { name: 'block Dana' });
    fireEvent.click(dialog.querySelector('button') as HTMLButtonElement);
    expect(state.push).not.toHaveBeenCalled();
  });

  it('opens the retained Block dialog for a DM, and leaves the open DM once blocked', async () => {
    choose(dm, 'Block Dana');
    const dialog = await screen.findByRole('dialog', { name: 'block Dana' });
    fireEvent.click(dialog.querySelector('button') as HTMLButtonElement);
    expect(state.push).toHaveBeenCalledWith('/dm?scope=drive%3Ad1');
  });

  it('opens the retained Report dialog for a DM', async () => {
    choose(dm, 'Report Dana');
    expect(await screen.findByRole('dialog', { name: 'report Dana' })).toBeTruthy();
  });
});
