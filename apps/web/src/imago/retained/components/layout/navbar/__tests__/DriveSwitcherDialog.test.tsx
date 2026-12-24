// @vitest-environment jsdom
import '@/imago/retained/test/setup';
/**
 * The drive picker is a dialog now, not a dropdown. These tests pin what it
 * OFFERS (three groups, two actions, a star, a current-drive mark) and what
 * choosing does (navigate, close, bump recency), against the real cmdk
 * dialog rendered in jsdom.
 */

import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Drive } from '@pagespace/lib/types';

const push = vi.fn();
let pathname = '/dashboard';
// The route is what makes a drive "current" in the picker; the store's
// currentDriveId is only a sidebar-synced mirror of it.
let params: { driveId?: string } = { driveId: 'k3xq9w2p7m' };
vi.mock('@/imago/retained-adapters/navigation', () => ({
  useRouter: () => ({ push }),
  useParams: () => params,
  usePathname: () => pathname,
}));

const fetchWithAuth = vi.fn((..._args: unknown[]) => Promise.resolve(new Response(null, { status: 200 })));
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  post: vi.fn(),
  del: vi.fn(),
}));

const createDialogSpy = vi.fn();
vi.mock('@/imago/retained/components/layout/left-sidebar/CreateDriveDialog', () => ({
  default: ({ isOpen }: { isOpen: boolean }) => {
    createDialogSpy(isOpen);
    return isOpen ? <div data-testid="create-drive-dialog" /> : null;
  },
}));

import DriveSwitcherDialog from '@/imago/retained/components/layout/navbar/DriveSwitcherDialog';
import { useDriveStore } from '@/hooks/useDrive';
import { useFavorites } from '@/imago/retained/hooks/useFavorites';

const buildDrive = (overrides: Partial<Drive> & Pick<Drive, 'id' | 'name'>): Drive => ({
  slug: overrides.name.toLowerCase().replace(/\s+/g, '-'),
  ownerId: 'user_1',
  isTrashed: false,
  trashedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  isOwned: true,
  ...overrides,
});

const drives: Drive[] = [
  buildDrive({ id: 'k3xq9w2p7m', name: 'Coffee Co.', lastAccessedAt: '2026-09-09T10:00:00.000Z' }),
  buildDrive({ id: 'v8n1t6zr4c', name: 'Engineering', lastAccessedAt: '2026-09-08T10:00:00.000Z' }),
  buildDrive({ id: 'h2s7d0yb5j', name: 'Marketing', lastAccessedAt: '2026-09-01T10:00:00.000Z' }),
  buildDrive({ id: 'q4f9l3mx8a', name: 'Old Stuff', isTrashed: true }),
];

const renderPicker = (onOpenChange = vi.fn()) => {
  render(<DriveSwitcherDialog open onOpenChange={onOpenChange} />);
  return { onOpenChange };
};

const group = (heading: string | RegExp) => {
  const headingEl = screen.getByText(heading);
  // cmdk: heading lives inside [cmdk-group]
  const groupEl = headingEl.closest('[cmdk-group]');
  if (!groupEl) throw new Error(`no cmdk group for ${String(heading)}`);
  return within(groupEl as HTMLElement);
};

describe('DriveSwitcherDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pathname = '/dashboard/k3xq9w2p7m';
    params = { driveId: 'k3xq9w2p7m' };
    useDriveStore.setState({ drives, currentDriveId: 'k3xq9w2p7m', isLoading: false, lastFetched: 0 });
    useFavorites.setState({
      driveIds: new Set(['k3xq9w2p7m']),
      pageIds: new Set(),
      favorites: [],
      isSynced: true,
      isLoading: false,
      addFavorite: vi.fn(async () => {}),
      removeFavorite: vi.fn(async () => {}),
    });
  });

  describe('what it offers', () => {
    it('given favorites and recents, should list Favorites, Recent, and All drives without the trash', () => {
      renderPicker();

      expect(group('Favorites').getByText('Coffee Co.')).toBeInTheDocument();
      expect(group('Recent').getByText('Engineering')).toBeInTheDocument();
      expect(group('Recent').queryByText('Coffee Co.')).not.toBeInTheDocument();
      expect(group(/All drives · 3/).getByText('Marketing')).toBeInTheDocument();
      expect(screen.queryByText('Old Stuff')).not.toBeInTheDocument();
    });

    it('given the actions bar, should offer Create drive above the list, outside it', () => {
      renderPicker();

      const create = screen.getByRole('button', { name: 'Create drive' });
      expect(create.closest('[cmdk-list]')).toBeNull();
    });

    it('given a route with no drive, should mark All drives as current even if the store still remembers one', () => {
      pathname = '/dashboard/tasks';
      params = {};
      renderPicker();

      // The store still says Coffee Co.; the route wins, so no row is current.
      expect(screen.queryAllByRole('option', { name: /current drive/ })).toHaveLength(0);

      const all = screen.getByRole('option', { name: 'All drives, current' });
      expect(all.getAttribute('data-current')).toBe('true');
      expect(all).toHaveAttribute('aria-current', 'true');
    });
  });

  describe('initial focus', () => {
    it('given a touch device, should open without focusing search and allow tapping it', async () => {
      const media = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
        matches: query === '(pointer: coarse)', media: query, onchange: null,
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
        addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: () => false,
      }));
      try {
        renderPicker();
        const search = screen.getByPlaceholderText('Search drives…');
        expect(search).not.toHaveFocus();
        expect(screen.getByRole('dialog')).toHaveFocus();
        await userEvent.click(search);
        expect(search).toHaveFocus();
      } finally {
        media.mockRestore();
      }
    });

    it('given a desktop keyboard, should focus search on opening', () => {
      renderPicker();
      expect(screen.getByPlaceholderText('Search drives…')).toHaveFocus();
    });
  });

  describe('on a phone', () => {
    // jsdom applies no media queries, so this pins the mechanism: the phone
    // placement is measured from the safe-area insets, not the screen edge.
    // The header pads the same inset, and in the iOS app it is a real notch.
    it('given the phone layout classes, should anchor below the top inset and stop above the bottom one', () => {
      renderPicker();

      const content = screen.getByRole('dialog').className;
      expect(content).toMatch(/max-sm:top-\[calc\(var\(--safe-area-top\)\+0\.75rem\)\]/);
      expect(content).toMatch(/max-sm:max-h-\[calc\(100dvh-var\(--safe-area-top\)-var\(--safe-area-bottom\)-1\.5rem\)\]/);
      expect(content).toMatch(/max-sm:translate-y-0/);
    });
  });

  describe('searching', () => {
    it('given a query, should filter every group and drop Recent, whose order means nothing under a query', async () => {
      // Fixture ids are opaque on purpose: cmdk's own filter matches on item
      // VALUE (group:id), so with `shouldFilter` left on it would hide every
      // row our name filter kept. Ids that happened to contain the name
      // fragment masked exactly that in the first cut of this file.
      renderPicker();

      await userEvent.type(screen.getByPlaceholderText('Search drives…'), 'engineering');

      expect(screen.queryByText('Recent')).not.toBeInTheDocument();
      expect(group('Results').getByText('Engineering')).toBeInTheDocument();
      expect(screen.queryByText('Marketing')).not.toBeInTheDocument();
      expect(screen.queryByText('Coffee Co.')).not.toBeInTheDocument();
    });

    it('given a query nothing matches, should say so', async () => {
      renderPicker();

      await userEvent.type(screen.getByPlaceholderText('Search drives…'), 'zzz');

      expect(screen.getByText('No drives match.')).toBeInTheDocument();
    });
  });

  describe('choosing', () => {

    it('given a star is tapped, should toggle the favorite and NOT switch drive', async () => {
      const { onOpenChange } = renderPicker();
      const addFavorite = useFavorites.getState().addFavorite;

      const row = group('Recent').getByText('Engineering').closest('[cmdk-item]') as HTMLElement;
      await userEvent.click(within(row).getByTestId('favorite-toggle'));

      expect(addFavorite).toHaveBeenCalledWith('v8n1t6zr4c', 'drive');
      expect(push).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
    });

    it('given a row highlighted from the keyboard, should show its star, not keep it hover-only', () => {
      renderPicker();

      const row = group('Recent').getByText('Engineering').closest('[cmdk-item]') as HTMLElement;
      const star = within(row).getByTestId('favorite-toggle');

      // cmdk marks the highlighted row data-selected="true"; the star follows it, as it follows hover.
      expect(star.className.split(' ')).toEqual(
        expect.arrayContaining(['opacity-0', 'group-hover/row:opacity-100', 'group-data-[selected=true]/row:opacity-100']),
      );
    });

    it('given Shift+Enter on the highlighted row, should toggle its favorite from the keyboard and NOT switch drive', async () => {
      // The star is pointer-only; this is the path a keyboard or screen-reader
      // user has, and the one the hint footer names.
      const { onOpenChange } = renderPicker();
      const addFavorite = useFavorites.getState().addFavorite;
      const input = screen.getByPlaceholderText('Search drives…');

      await userEvent.type(input, 'marketing');
      await userEvent.keyboard('{Shift>}{Enter}{/Shift}');

      expect(addFavorite).toHaveBeenCalledWith('h2s7d0yb5j', 'drive');
      expect(push).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
    });

    it('given a query nothing matches, Enter should do nothing rather than leave the drive', async () => {
      const { onOpenChange } = renderPicker();

      await userEvent.type(screen.getByPlaceholderText('Search drives…'), 'zzz');
      expect(screen.queryByRole('option')).not.toBeInTheDocument();
      await userEvent.keyboard('{Enter}');

      expect(push).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
    });

    it('given the focus you are already in, should close without navigating', async () => {
      pathname = '/dashboard/dms/thread_1';
      params = {};
      const { onOpenChange } = renderPicker();

      await userEvent.click(screen.getByRole('option', { name: 'All drives, current' }));

      expect(push).not.toHaveBeenCalled();
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it('given Shift+Enter while All drives is highlighted, should do nothing rather than navigate', async () => {
      const { onOpenChange } = renderPicker();

      await userEvent.keyboard('{Shift>}{Enter}{/Shift}');

      expect(push).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
    });

    it('given Create drive, should hand off to the create dialog', async () => {
      const { onOpenChange } = renderPicker();

      await userEvent.click(screen.getByRole('button', { name: 'Create drive' }));

      expect(screen.getByTestId('create-drive-dialog')).toBeInTheDocument();
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });
});
