// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '@/lib/auth/auth-fetch';
import { useDriveStore, type Drive } from '@/hooks/useDrive';
import type { TreePage } from '@/hooks/usePageTree';
import { useMultiSelectStore } from '@/stores/useMultiSelectStore';
import { PageTreeItem, type PageTreeItemProps } from '@/imago/retained/components/layout/left-sidebar/page-tree/PageTreeItem';

vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useParams: () => ({ driveId: 'drive-1' }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/imago/retained/hooks/useFavorites', () => ({
  useFavorites: () => ({ addFavorite: vi.fn(), removeFavorite: vi.fn(), isFavorite: () => false }),
}));
vi.mock('@/imago/retained/components/common/PageViewers', () => ({ PageViewersInline: () => null }));
vi.mock('@/imago/retained/components/layout/middle-content/content-header/page-settings/ShareDialog', () => ({
  ShareDialog: ({ open, driveId }: { open: boolean; driveId?: string }) => <p data-drive={driveId}>{open ? 'Permissions open' : 'Permissions mounted'}</p>,
}));
vi.mock('@/imago/retained/components/dialogs/MovePageDialog', () => ({ MovePageDialog: () => null }));
vi.mock('@/imago/retained/components/dialogs/CopyPageDialog', () => ({ CopyPageDialog: () => null }));
vi.mock('@/imago/retained/components/dialogs/RenameDialog', () => ({
  RenameDialog: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <p>Rename dialog</p> : null),
}));
vi.mock('@/imago/retained/components/dialogs/DeletePageDialog', () => ({
  DeletePageDialog: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <p>Trash dialog</p> : null),
}));
const { patchMock, postMock, delMock, toastSuccess, toastError } = vi.hoisted(() => ({
  patchMock: vi.fn(async () => ({})), postMock: vi.fn(), delMock: vi.fn(), toastSuccess: vi.fn(), toastError: vi.fn(),
}));
vi.mock('@/lib/auth/auth-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/auth-fetch')>()),
  patch: patchMock,
  post: postMock,
  del: delMock,
}));
vi.mock('sonner', () => ({ toast: { loading: () => 'toast-1', success: toastSuccess, error: toastError } }));

afterEach(cleanup);

const page = (id: string, title: string, children: TreePage[] = []) =>
  ({ id, title, type: 'DOCUMENT', position: 1, children, parentId: null }) as unknown as TreePage;

const propsOf = (overrides: Partial<PageTreeItemProps>): PageTreeItemProps => ({
  item: page('page-1', 'Roadmap'),
  driveId: 'drive-1',
  depth: 0,
  isActive: false,
  isOver: false,
  dropPosition: null,
  projected: null,
  handleProps: { ref: () => undefined, listeners: undefined, attributes: {} as PageTreeItemProps['handleProps']['attributes'] },
  wrapperProps: { ref: () => undefined, style: {} },
  isExpanded: false,
  onToggleExpand: () => undefined,
  onOpenCreateDialog: () => undefined,
  mutate: () => undefined,
  ...overrides,
});

const show = (overrides: Partial<PageTreeItemProps> = {}) => render(<PageTreeItem {...propsOf(overrides)} />);

const link = (name: string) => screen.getByRole('link', { name });

describe('PageTreeItem row actions without a right-click (IMX-6.7)', () => {
  it('a ⋯ on the row opens the row’s actions', () => {
    show();
    act(() => {
      fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Roadmap' }), { key: 'Enter' });
    });
    for (const name of ['Rename', 'Move to...', 'Trash']) {
      expect(screen.queryByRole('menuitem', { name })).not.toBeNull();
    }
  });

  it('the ⋯ shows on hover and focus, and always on a touch screen', () => {
    show();
    const classes = screen.getByRole('button', { name: 'Actions for Roadmap' }).parentElement?.className ?? '';
    for (const token of ['opacity-0', 'group-hover:opacity-100', 'group-focus-within:opacity-100', '[@media(pointer:coarse)]:opacity-100']) {
      expect(classes.split(' ')).toContain(token);
    }
  });
});

describe('PageTreeItem permissions', () => {
  it('mounts the permissions dialog only once it is asked for, so a tree of rows asks the server nothing', () => {
    show();
    expect(screen.queryByText(/^Permissions (open|mounted)$/)).toBeNull();
    act(() => {
      fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Roadmap' }), { key: 'Enter' });
    });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Permissions' }));
    expect(screen.getByText('Permissions open')).toBeTruthy();
  });
});

describe('PageTreeItem in the tree of a drive the address does not name (All drives)', () => {
  const choose = (name: string) => {
    act(() => {
      fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Roadmap' }), { key: 'Enter' });
    });
    fireEvent.click(screen.getByRole('menuitem', { name }));
  };
  const drive = (id: string, isOwned: boolean) => ({ id, name: id, isOwned, role: isOwned ? 'OWNER' : 'MEMBER', kind: 'STANDARD', homePageId: null }) as unknown as Drive;

  afterEach(() => {
    useDriveStore.setState({ drives: [] });
    useMultiSelectStore.getState().exitMultiSelectMode();
  });

  it('links to the page in its own drive', () => {
    show({ driveId: 'drive-2' });
    expect(link('Roadmap').getAttribute('href')).toMatch(/\/drive-2\/files\/page-1$/);
  });

  it('sets the front page of its own drive', async () => {
    useDriveStore.setState({ drives: [drive('drive-1', false), drive('drive-2', true)] });
    show({ driveId: 'drive-2' });
    choose('Set as site front page');
    await waitFor(() => expect(patchMock).toHaveBeenCalledWith('/api/drives/drive-2', { homePageId: 'page-1' }));
    await waitFor(() => expect(useDriveStore.getState().drives.map((d) => d.homePageId)).toEqual([null, 'page-1']));
  });

  it('selects pages in its own drive', () => {
    show({ driveId: 'drive-2' });
    choose('Select multiple');
    const { activeDriveId, selectedPages } = useMultiSelectStore.getState();
    expect([activeDriveId, selectedPages.get('page-1')?.driveId]).toEqual(['drive-2', 'drive-2']);
    expect(screen.getByRole('checkbox', { name: 'Select Roadmap' })).toBeTruthy();
  });

  it('asks for permissions in its own drive', () => {
    show({ driveId: 'drive-2' });
    choose('Permissions');
    expect(screen.getByText('Permissions open').getAttribute('data-drive')).toBe('drive-2');
  });
});

describe('PageTreeItem keyboard (IMX-6.7)', () => {
  it('F2 opens Rename and Delete opens Trash', () => {
    show();
    fireEvent.keyDown(link('Roadmap'), { key: 'F2' });
    expect(screen.getByText('Rename dialog')).toBeTruthy();
    fireEvent.keyDown(link('Roadmap'), { key: 'Delete' });
    expect(screen.getByText('Trash dialog')).toBeTruthy();
  });

  it('Shift+F10 and the ContextMenu key open the row’s menu', () => {
    show();
    fireEvent.keyDown(link('Roadmap'), { key: 'F10', shiftKey: true });
    expect(screen.queryByRole('menuitem', { name: 'Rename' })).not.toBeNull();
    cleanup();
    show();
    fireEvent.keyDown(link('Roadmap'), { key: 'ContextMenu' });
    expect(screen.queryByRole('menuitem', { name: 'Rename' })).not.toBeNull();
  });

  it('Right expands a closed row and Left collapses an open one', () => {
    const onToggleExpand = vi.fn();
    const parent = page('page-1', 'Roadmap', [page('child', 'Q1')]);
    show({ item: parent, onToggleExpand });
    fireEvent.keyDown(link('Roadmap'), { key: 'ArrowRight' });
    expect(onToggleExpand).toHaveBeenCalledWith('page-1');
    cleanup();
    show({ item: parent, isExpanded: true, onToggleExpand });
    fireEvent.keyDown(link('Roadmap'), { key: 'ArrowLeft' });
    expect(onToggleExpand).toHaveBeenCalledTimes(2);
  });

  it('Up and Down move focus between rows; Right enters a child, Left returns to the parent', async () => {
    const parent = page('page-1', 'Roadmap', [page('child', 'Q1')]);
    render(
      <nav>
        <PageTreeItem {...propsOf({ item: parent, isExpanded: true })} />
        <PageTreeItem {...propsOf({ item: page('child', 'Q1'), depth: 1 })} />
        <PageTreeItem {...propsOf({ item: page('page-2', 'Hiring') })} />
      </nav>,
    );
    link('Roadmap').focus();
    fireEvent.keyDown(link('Roadmap'), { key: 'ArrowDown' });
    await waitFor(() => expect(document.activeElement).toBe(link('Q1')));
    fireEvent.keyDown(link('Q1'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(link('Hiring'));
    fireEvent.keyDown(link('Hiring'), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(link('Q1'));
    fireEvent.keyDown(link('Q1'), { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(link('Roadmap'));
    fireEvent.keyDown(link('Roadmap'), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(link('Q1'));
  });

  it('ignores the keys while the row is being dragged', () => {
    show({ isActive: true });
    fireEvent.keyDown(link('Roadmap'), { key: 'F2' });
    expect(screen.queryByText('Rename dialog')).toBeNull();
  });
});

describe('PageTreeItem in the trash', () => {
  it('shows what the server says about the restore', async () => {
    const message = 'Page restored successfully. 2 pages below it stayed in the trash.';
    postMock.mockResolvedValue({ message });
    show({ isTrashView: true });
    fireEvent.keyDown(link('Roadmap'), { key: 'F10', shiftKey: true });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restore' }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(message, { id: 'toast-1' }));
    expect(postMock).toHaveBeenCalledWith('/api/pages/page-1/restore');
  });

  it('shows the message of the server after Delete forever, and its reason when it refuses', async () => {
    const message = "Page permanently deleted. 1 page below it wasn't deleted and moved up.";
    const deleteForever = () => {
      fireEvent.keyDown(link('Roadmap'), { key: 'F10', shiftKey: true });
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Permanently' }));
    };
    show({ isTrashView: true });
    delMock.mockResolvedValueOnce({ message });
    deleteForever();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(message, { id: 'toast-1' }));
    delMock.mockRejectedValueOnce(new ApiRequestError('Memory pages stay.', 403));
    deleteForever();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Memory pages stay.', { id: 'toast-1' }));
  });
});
