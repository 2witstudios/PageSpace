// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DriveSummary } from './drives';

const state = vi.hoisted(() => ({
  client: { apiFetch: vi.fn(async () => ({})) },
  favorites: undefined as unknown,
  mutate: vi.fn(async () => undefined),
  toast: { loading: vi.fn(() => 'id'), success: vi.fn(), error: vi.fn() },
  store: { addFavorite: vi.fn(async () => undefined), removeFavorite: vi.fn(async () => undefined) },
  drives: { updateDrive: vi.fn(), removeDrive: vi.fn() },
}));

vi.mock('@/imago/api/swr-provider', () => ({ useApiClient: () => state.client }));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: unknown }) => children }));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('swr', () => ({
  default: (key: string) => ({ data: key === '/api/user/favorites' ? state.favorites : undefined }),
  useSWRConfig: () => ({ mutate: state.mutate }),
}));
vi.mock('@/imago/retained/hooks/useFavorites', () => ({ useFavorites: { getState: () => state.store } }));
vi.mock('@/hooks/useDrive', () => ({ useDriveStore: { getState: () => state.drives } }));
vi.mock('@/imago/retained/components/dialogs/RenameDialog', () => ({
  RenameDialog: ({ isOpen, onRename }: { isOpen: boolean; onRename: (name: string) => void }) =>
    isOpen ? (
      <button type="button" onClick={() => onRename('Renamed')}>
        Save name
      </button>
    ) : null,
}));
vi.mock('@/imago/retained/components/dialogs/DeleteDriveDialog', () => ({
  DeleteDriveDialog: ({ isOpen, onConfirm }: { isOpen: boolean; onConfirm: () => void }) =>
    isOpen ? (
      <button type="button" onClick={onConfirm}>
        Confirm trash
      </button>
    ) : null,
}));

import { DriveBranch, driveRowOpen } from './drive-list';

const owned: DriveSummary = { id: 'd1', name: 'Launch', kind: 'STANDARD', canManage: true };
const joined: DriveSummary = { id: 'd2', name: 'Shared', kind: 'STANDARD' };

afterEach(() => {
  cleanup();
  state.favorites = undefined;
  vi.clearAllMocks();
});

const body = vi.fn((drive: DriveSummary) => <p>Pages of {drive.name}</p>);
const show = (object: { driveId: string; id: string } | null = null) =>
  render(<>{[owned, joined].map((drive) => <DriveBranch key={drive.id} drive={drive} section="files" object={object} roomy={false} body={() => body(drive)} />)}</>);
const labels = (name: string) => within(screen.getByRole('menu', { name })).getAllByRole('menuitem').map((item) => item.textContent);

describe('drive rows (IMX-6.2)', () => {
  it('each row opens and closes its drive in place, asks for nothing until it does, and carries a ⋯', () => {
    show();
    expect(body).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Shared' }));
    expect(screen.getByText('Pages of Shared')).toBeTruthy();
    expect(screen.queryByText('Pages of Launch')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Shared' }));
    expect(screen.queryByText('Pages of Shared')).toBeNull();
    expect(screen.getByRole('button', { name: 'Actions for Launch' })).toBeTruthy();
  });

  it('the drive that holds what is open is open for it, until the viewer closes it', () => {
    show({ driveId: 'd1', id: 'plan' });
    expect(screen.getByText('Pages of Launch')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Launch' }));
    expect(screen.queryByText('Pages of Launch')).toBeNull();
    const open = (kept: string, id: string) => driveRowOpen(kept, 'd1', { driveId: 'd1', id });
    expect([open('closed:plan', 'plan'), open('closed:plan', 'notes'), driveRowOpen('open', 'd1', null), driveRowOpen('', 'd1', null)]).toEqual([false, true, true, false]);
  });

  it('Open in the ⋯ makes the drive the choice', () => {
    show();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Shared' }));
    expect(screen.getByRole('menuitem', { name: 'Open' }).getAttribute('href')).toBe('/d2/files?scope=drive%3Ad2');
  });

  it('a managed drive offers the full set from its ⋯', () => {
    show();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Launch' }), { key: 'Enter' });
    expect(labels('Actions for Launch')).toEqual(['Open', 'Open in new tab', 'Rename', 'Favorite', 'Drive settings', 'Members', 'Move to Trash']);
  });

  it('a member’s drive opens from a right-click with the member set', () => {
    state.favorites = { favorites: [{ id: 'f', itemType: 'drive', drive: { id: 'd2' } }] };
    show();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Shared' }));
    expect(labels('Actions for Shared')).toEqual(['Open', 'Open in new tab', 'Unfavorite', 'Members']);
  });

  it('Favorite adds the drive to favorites and refreshes them', async () => {
    show();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Launch' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Favorite' }));
    await waitFor(() => expect(state.store.addFavorite).toHaveBeenCalledWith('d1', 'drive'));
    await waitFor(() => expect(state.mutate).toHaveBeenCalledWith('/api/user/favorites'));
  });

  it('Rename patches the drive’s name', async () => {
    show();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Launch' }), { key: 'F10', shiftKey: true });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(state.client.apiFetch).toHaveBeenCalledWith('/api/drives/d1', { method: 'PATCH', json: { name: 'Renamed' } }));
    expect(state.drives.updateDrive).toHaveBeenCalledWith('d1', { name: 'Renamed' });
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Drive renamed.', { id: 'id' }));
  });

  it('Move to Trash deletes the drive once confirmed', async () => {
    show();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Launch' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm trash' }));
    await waitFor(() => expect(state.client.apiFetch).toHaveBeenCalledWith('/api/drives/d1', { method: 'DELETE' }));
    expect(state.drives.removeDrive).toHaveBeenCalledWith('d1');
  });

  it('Unfavorite removes a favorited drive', async () => {
    state.favorites = { favorites: [{ id: 'f', itemType: 'drive', drive: { id: 'd2' } }] };
    show();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Shared' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unfavorite' }));
    await waitFor(() => expect(state.store.removeFavorite).toHaveBeenCalledWith('d2', 'drive'));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Drive removed from favorites.', { id: 'id' }));
  });

  it('a failed favorite, rename or trash says so and still closes its dialog', async () => {
    state.store.addFavorite.mockRejectedValueOnce(new Error('nope'));
    state.client.apiFetch.mockRejectedValueOnce(new Error('nope')).mockRejectedValueOnce(new Error('nope'));
    show();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Launch' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Favorite' }));
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('Error updating favorites.', { id: 'id' }));

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Launch' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('Error renaming drive.', { id: 'id' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save name' })).toBeNull());
    expect(state.drives.updateDrive).not.toHaveBeenCalled();

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Launch' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm trash' }));
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('Error moving drive to trash.', { id: 'id' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm trash' })).toBeNull());
    expect(state.drives.removeDrive).not.toHaveBeenCalled();
  });

  it('Settings and Members are links into the drive', () => {
    show();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Launch' }));
    const menu = screen.getByRole('menu', { name: 'Actions for Launch' });
    expect(within(menu).getByRole('menuitem', { name: 'Drive settings' }).getAttribute('href')).toBe('/d1/settings');
    expect(within(menu).getByRole('menuitem', { name: 'Members' }).getAttribute('href')).toBe('/d1/members');
  });
});
