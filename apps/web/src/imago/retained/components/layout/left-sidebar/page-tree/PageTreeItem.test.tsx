// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import type { TreePage } from '@/hooks/usePageTree';
import { PageTreeItem, type PageTreeItemProps } from './PageTreeItem';

vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ driveId: 'drive-1' }),
}));
vi.mock('@/imago/retained/hooks/useFavorites', () => ({
  useFavorites: () => ({ addFavorite: vi.fn(), removeFavorite: vi.fn(), isFavorite: () => false }),
}));
vi.mock('@/imago/retained/components/common/PageViewers', () => ({ PageViewersInline: () => null }));
vi.mock('@/imago/retained/components/layout/middle-content/content-header/page-settings/ShareDialog', () => ({ ShareDialog: () => null }));
vi.mock('@/imago/retained/components/dialogs/MovePageDialog', () => ({ MovePageDialog: () => null }));
vi.mock('@/imago/retained/components/dialogs/CopyPageDialog', () => ({ CopyPageDialog: () => null }));
vi.mock('@/imago/retained/components/dialogs/RenameDialog', () => ({
  RenameDialog: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <p>Rename dialog</p> : null),
}));
vi.mock('@/imago/retained/components/dialogs/DeletePageDialog', () => ({
  DeletePageDialog: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <p>Trash dialog</p> : null),
}));

afterEach(cleanup);

// jsdom has no matchMedia; the row reads the device tier and the pointer through it.
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  addListener: () => undefined,
  removeListener: () => undefined,
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const item = { id: 'page-1', title: 'Roadmap', type: 'DOCUMENT', position: 1, children: [], parentId: null } as unknown as TreePage;

const show = (overrides: Partial<PageTreeItemProps> = {}) => {
  const moves: [string, 'up' | 'down'][] = [];
  const props: PageTreeItemProps = {
    item,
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
    onMoveStep: (id, direction) => moves.push([id, direction]),
    canMoveUp: true,
    canMoveDown: false,
    ...overrides,
  };
  render(<PageTreeItem {...props} />);
  return { moves };
};

/** Opens a Radix menu trigger the way a keyboard does (jsdom has no PointerEvent). */
const openMenu = (trigger: HTMLElement) => {
  act(() => {
    fireEvent.keyDown(trigger, { key: 'Enter' });
  });
};

describe('PageTreeItem row actions without a right-click', () => {
  test('a visible actions button opens the row’s actions', () => {
    show();
    const trigger = screen.getByRole('button', { name: 'Actions for Roadmap' });
    openMenu(trigger);
    assert({
      given: 'the row’s actions button, opened',
      should: 'offer the same actions as its context menu',
      actual: ['Rename', 'Move to...', 'Trash'].map((name) => screen.queryByRole('menuitem', { name }) !== null),
      expected: [true, true, true],
    });
  });

  test('Move up and Move down reorder without dragging', () => {
    const { moves } = show();
    openMenu(screen.getByRole('button', { name: 'Actions for Roadmap' }));
    const up = screen.getByRole('menuitem', { name: 'Move up' });
    const down = screen.getByRole('menuitem', { name: 'Move down' });
    act(() => {
      fireEvent.click(up);
    });
    assert({
      given: 'a page with a sibling above it and none below, and Move up chosen',
      should: 'move it up, and offer Move down disabled',
      actual: [moves, down.getAttribute('aria-disabled') ?? down.getAttribute('data-disabled')],
      expected: [[['page-1', 'up']], 'true'],
    });
  });

  test('a long press on the title opens the context menu', () => {
    vi.useFakeTimers();
    try {
      show();
      const link = screen.getByRole('link', { name: 'Roadmap' });
      act(() => {
        fireEvent.pointerDown(link, { pointerType: 'touch', clientX: 10, clientY: 10 });
      });
      act(() => {
        vi.advanceTimersByTime(800);
      });
      assert({
        given: 'a finger held on the page title',
        should: 'reach the row’s context-menu trigger, whose long press opens the actions',
        actual: screen.queryByRole('menuitem', { name: 'Rename' }) !== null,
        expected: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a roomy row’s chevron is a finger-sized target', () => {
    const parent = { ...item, children: [{ ...item, id: 'child' }] } as unknown as TreePage;
    show({ item: parent, roomyRows: true });
    const chevron = screen.getByRole('button', { name: 'Expand' });
    assert({
      given: 'a page with children in a roomy (phone or touch) row',
      should: 'make its disclosure the row’s full 44px height and 24px wide, not a 16px square',
      actual: ['h-11', 'w-6'].every((token) => chevron.classList.contains(token)) && !chevron.classList.contains('h-4'),
      expected: true,
    });
  });

  test('the hover controls show while one holds focus (IMX-6.12)', () => {
    show();
    const controls = screen.getByRole('button', { name: 'Add child page' }).parentElement;
    assert({
      given: 'a row not hovered, its Add child and actions buttons reached by Tab',
      should: 'stay hidden only until focus is inside them, rather than take focus invisibly',
      actual: [controls?.classList.contains('opacity-0'), controls?.classList.contains('focus-within:opacity-100')],
      expected: [true, true],
    });
  });
});

const pageOf = (id: string, title: string, children: TreePage[] = []) =>
  ({ id, title, type: 'DOCUMENT', position: 1, children, parentId: null }) as unknown as TreePage;

const rowProps = (overrides: Partial<PageTreeItemProps>): PageTreeItemProps => ({
  item,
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

const title = (name: string) => screen.getByRole('link', { name });

describe('PageTreeItem keyboard and ⋯ (IMX-6.7)', () => {
  test('the ⋯ shows on hover and keyboard focus, and always on a touch screen', () => {
    show();
    const classes = (screen.getByRole('button', { name: 'Actions for Roadmap' }).parentElement?.className ?? '').split(' ');
    assert({
      given: 'a row’s ⋯ on a fine pointer, not hovered',
      should: 'be hidden until the row is hovered or holds focus, and shown on a coarse pointer',
      actual: ['opacity-0', 'group-hover:opacity-100', 'group-focus-within:opacity-100', '[@media(pointer:coarse)]:opacity-100'].every((token) => classes.includes(token)),
      expected: true,
    });
  });

  test('F2 renames, Delete trashes, Shift+F10 opens the row menu', () => {
    show();
    fireEvent.keyDown(title('Roadmap'), { key: 'F2' });
    fireEvent.keyDown(title('Roadmap'), { key: 'Delete' });
    fireEvent.keyDown(title('Roadmap'), { key: 'F10', shiftKey: true });
    assert({
      given: 'F2, Delete and Shift+F10 on a focused row',
      should: 'open Rename, the Trash confirmation and the row’s actions',
      actual: [screen.queryByText('Rename dialog') !== null, screen.queryByText('Trash dialog') !== null, screen.queryByRole('menuitem', { name: 'Move to...' }) !== null],
      expected: [true, true, true],
    });
  });

  test('arrows move focus between rows, into a child and back to its parent', async () => {
    const parent = pageOf('page-1', 'Roadmap', [pageOf('child', 'Q1')]);
    render(
      <nav>
        <PageTreeItem {...rowProps({ item: parent, isExpanded: true })} />
        <PageTreeItem {...rowProps({ item: pageOf('child', 'Q1'), depth: 1 })} />
        <PageTreeItem {...rowProps({ item: pageOf('page-2', 'Hiring') })} />
      </nav>,
    );
    title('Roadmap').focus();
    fireEvent.keyDown(title('Roadmap'), { key: 'ArrowDown' });
    await waitFor(() => document.activeElement === title('Q1'));
    const path: (string | null)[] = [document.activeElement?.textContent ?? null];
    for (const key of ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight']) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key });
      path.push(document.activeElement?.textContent ?? null);
    }
    assert({
      given: 'Down, Down, Up, Left, Right from the open parent',
      should: 'walk Q1, Hiring, Q1, Roadmap, Q1',
      actual: path,
      expected: ['Q1', 'Hiring', 'Q1', 'Roadmap', 'Q1'],
    });
  });

  test('Right opens a closed row and Left closes an open one', () => {
    const toggled: string[] = [];
    const parent = pageOf('page-1', 'Roadmap', [pageOf('child', 'Q1')]);
    render(<PageTreeItem {...rowProps({ item: parent, onToggleExpand: (id) => toggled.push(id) })} />);
    fireEvent.keyDown(title('Roadmap'), { key: 'ArrowRight' });
    cleanup();
    render(<PageTreeItem {...rowProps({ item: parent, isExpanded: true, onToggleExpand: (id) => toggled.push(id) })} />);
    fireEvent.keyDown(title('Roadmap'), { key: 'ArrowLeft' });
    assert({ given: 'Right on a closed parent, then Left on an open one', should: 'toggle it each time', actual: toggled, expected: ['page-1', 'page-1'] });
  });
});
