// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PageActionDialog } from '../page-actions/page-actions-model';

const state = vi.hoisted(() => ({
  tree: [{ id: 'plan', children: [{ id: 'kid' }] }] as unknown,
  patch: vi.fn(async () => ({})),
  del: vi.fn(async () => ({})),
  toast: { loading: vi.fn(() => 'id'), success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  mutate: vi.fn(async () => undefined),
  openQuickCreate: vi.fn(),
  page: { title: 'Q4 Launch Plan', type: 'DOCUMENT', isPrivate: false, parentId: null } as Record<string, unknown> | undefined,
}));

vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: unknown }) => children }));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('swr', () => ({ default: () => ({ data: state.tree }), useSWRConfig: () => ({ mutate: state.mutate }) }));
vi.mock('@/lib/auth/auth-fetch', () => ({ patch: state.patch, del: state.del }));
vi.mock('@/imago/retained/stores/useUIStore', () => ({ useUIStore: { getState: () => ({ openQuickCreate: state.openQuickCreate }) } }));
vi.mock('../page-object/page-object', () => ({
  usePage: () => ({ data: state.page }),
  pageKey: (id: string) => `/api/pages/${id}`,
}));
vi.mock('@/imago/retained/components/dialogs/MovePageDialog', () => ({ MovePageDialog: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <p>Move dialog</p> : null) }));
vi.mock('@/imago/retained/components/dialogs/CopyPageDialog', () => ({ CopyPageDialog: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <p>Copy dialog</p> : null) }));
vi.mock('@/imago/retained/components/layout/middle-content/content-header/page-settings/ShareDialog', () => ({
  ShareDialog: ({ open, defaultTab }: { open?: boolean; defaultTab?: string }) =>
    open ? <p>{defaultTab === 'share' ? 'Share dialog' : 'Permissions dialog'}</p> : null,
}));

import { PageHeadDialogs, openAddChild } from './page-head-dialogs';

const show = (dialog: PageActionDialog | null, onClose = vi.fn()) => {
  render(<PageHeadDialogs pageId="plan" driveId="d1" dialog={dialog} onClose={onClose} />);
  return onClose;
};

afterEach(() => {
  cleanup();
  state.tree = [{ id: 'plan', children: [{ id: 'kid' }] }];
  state.page = { title: 'Q4 Launch Plan', type: 'DOCUMENT', isPrivate: false, parentId: null };
  vi.clearAllMocks();
  state.patch.mockImplementation(async () => ({}));
  state.del.mockImplementation(async () => ({}));
});

describe('PageHeadDialogs (IMC-9.4, 9.5)', () => {
  it('saving Rename patches the title and toasts', async () => {
    const onClose = show('rename');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Q1 Plan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Page renamed.', { id: 'id' }));
    expect(state.patch).toHaveBeenCalledWith('/api/pages/plan', { title: 'Q1 Plan' });
    expect(onClose).toHaveBeenCalled();
  });

  it('refreshes the Files tree the folder page and browser read, not only the page tree (IMX-6.3)', async () => {
    show('rename');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Q1 Plan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(state.mutate).toHaveBeenCalledWith(['imago:file-tree', 'd1']));
    expect(state.mutate).toHaveBeenCalledWith('/api/drives/d1/pages');
  });

  it('Trash with pages inside offers both variants; "page only" keeps the contents', async () => {
    show('trash');
    fireEvent.click(screen.getByRole('button', { name: 'Move Page Only' }));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Page moved to trash.', { id: 'id' }));
    expect(state.del).toHaveBeenCalledWith('/api/pages/plan', { trash_children: false });
    expect(screen.queryByRole('button', { name: 'Move Page and All Contents' })).not.toBeNull();
  });

  it('Trash says when the page could not be taken off the public site', async () => {
    state.del.mockResolvedValue({ stillPublished: [{ pageId: 'plan', title: 'Plan', canUnpublish: true }] });
    show('trash');
    fireEvent.click(screen.getByRole('button', { name: 'Move Page Only' }));
    await waitFor(() => expect(state.toast.warning).toHaveBeenCalledWith('“Plan” could not be taken off the public site.', expect.anything()));
  });

  it('Trash without pages inside is one Move to Trash', async () => {
    state.tree = [{ id: 'plan' }];
    show('trash');
    expect(screen.queryByRole('button', { name: 'Move Page Only' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Move to Trash' }));
    await waitFor(() => expect(state.del).toHaveBeenCalledWith('/api/pages/plan', { trash_children: true }));
  });

  it('opens Move to…, Copy to… and Permissions for the page', () => {
    for (const [dialog, text] of [['move', 'Move dialog'], ['copy', 'Copy dialog'], ['permissions', 'Permissions dialog'], ['share', 'Share dialog']] as const) {
      show(dialog);
      expect(screen.queryByText(text)).not.toBeNull();
      cleanup();
    }
  });

  it('Add child page opens the create palette under the page', () => {
    openAddChild('plan', 'd2');
    expect(state.openQuickCreate).toHaveBeenCalledWith('plan', null, 'd2');
  });
});

describe('PageHeadDialogs failures (IMC-9.4, 9.5)', () => {
  it('a failed rename toasts the error and still closes', async () => {
    state.patch.mockRejectedValue(new Error('nope'));
    const onClose = show('rename');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Q1 Plan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('Error renaming page.', { id: 'id' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('a failed trash toasts the error and still closes', async () => {
    state.del.mockRejectedValue(new Error('nope'));
    state.tree = [{ id: 'plan' }];
    const onClose = show('trash');
    fireEvent.click(screen.getByRole('button', { name: 'Move to Trash' }));
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('Error moving page to trash.', { id: 'id' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('renders no dialogs until the page has loaded', () => {
    state.page = undefined;
    show('rename');
    expect(screen.queryByLabelText('Name')).toBeNull();
  });
});
