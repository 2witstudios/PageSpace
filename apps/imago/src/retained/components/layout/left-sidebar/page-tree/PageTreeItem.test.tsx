// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import type { TreePage } from '@/retained/hooks/usePageTree';
import { PageTreeItem, type PageTreeItemProps } from './PageTreeItem';

vi.mock('@/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/retained-adapters/navigation')>()),
  useParams: () => ({ driveId: 'drive-1' }),
}));
vi.mock('@/retained/hooks/useFavorites', () => ({
  useFavorites: () => ({ addFavorite: vi.fn(), removeFavorite: vi.fn(), isFavorite: () => false }),
}));
vi.mock('@/retained/components/common/PageViewers', () => ({ PageViewersInline: () => null }));
vi.mock('@/retained/components/layout/middle-content/content-header/page-settings/ShareDialog', () => ({ ShareDialog: () => null }));
vi.mock('@/retained/components/dialogs/MovePageDialog', () => ({ MovePageDialog: () => null }));
vi.mock('@/retained/components/dialogs/CopyPageDialog', () => ({ CopyPageDialog: () => null }));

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
