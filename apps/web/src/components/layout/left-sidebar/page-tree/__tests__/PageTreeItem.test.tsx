import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TreePage } from '@/hooks/usePageTree';
import { PageTreeItem, type PageTreeItemProps } from '../PageTreeItem';

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useParams: () => ({ driveId: 'drive-1' }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/hooks/useFavorites', () => ({
  useFavorites: () => ({ addFavorite: vi.fn(), removeFavorite: vi.fn(), isFavorite: () => false }),
}));
vi.mock('@/components/common/PageViewers', () => ({ PageViewersInline: () => null }));
vi.mock('@/components/layout/middle-content/content-header/page-settings/ShareDialog', () => ({ ShareDialog: () => null }));
vi.mock('@/components/dialogs/MovePageDialog', () => ({ MovePageDialog: () => null }));
vi.mock('@/components/dialogs/CopyPageDialog', () => ({ CopyPageDialog: () => null }));
vi.mock('@/components/dialogs/RenameDialog', () => ({
  RenameDialog: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <p>Rename dialog</p> : null),
}));
vi.mock('@/components/dialogs/DeletePageDialog', () => ({
  DeletePageDialog: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <p>Trash dialog</p> : null),
}));

afterEach(cleanup);

const page = (id: string, title: string, children: TreePage[] = []) =>
  ({ id, title, type: 'DOCUMENT', position: 1, children, parentId: null }) as unknown as TreePage;

const propsOf = (overrides: Partial<PageTreeItemProps>): PageTreeItemProps => ({
  item: page('page-1', 'Roadmap'),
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

  it('a long press on the title opens the context menu', () => {
    vi.useFakeTimers();
    try {
      show();
      act(() => {
        fireEvent.pointerDown(link('Roadmap'), { pointerType: 'touch', clientX: 10, clientY: 10 });
      });
      act(() => {
        vi.advanceTimersByTime(800);
      });
      expect(screen.queryByRole('menuitem', { name: 'Rename' })).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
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
