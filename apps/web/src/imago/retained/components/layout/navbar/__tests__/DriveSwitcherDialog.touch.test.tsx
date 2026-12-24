// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';

const pointer = vi.hoisted(() => ({ coarse: false }));
vi.mock('@/lib/pointer-capability', async (original) => ({
  ...(await original<typeof import('@/lib/pointer-capability')>()),
  detectCoarsePointer: () => pointer.coarse,
}));
vi.mock('@/imago/retained-adapters/navigation', () => ({ imagoHref: (href: string) => href, useRouter: () => ({ push: vi.fn() }), useParams: () => ({}), usePathname: () => '/dashboard' }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))), post: vi.fn(), del: vi.fn() }));
vi.mock('@/imago/retained/components/layout/left-sidebar/CreateDriveDialog', () => ({ default: () => null }));
vi.mock('@/hooks/useMyOrganizations', () => ({ useMyOrganizations: () => ({ organizations: [] }) }));

import DrivePickerDialog from '@/imago/retained/components/agents/DrivePickerDialog';
import DriveSwitcherDialog from '../DriveSwitcherDialog';
import { useDriveStore } from '@/hooks/useDrive';
import { useFavorites } from '@/imago/retained/hooks/useFavorites';

const open = (coarse: boolean, onOpenChange = vi.fn()) => {
  pointer.coarse = coarse;
  render(<DriveSwitcherDialog open onOpenChange={onOpenChange} />);
  return screen.getByPlaceholderText('Search drives…');
};

describe('DriveSwitcherDialog and the on-screen keyboard', () => {
  beforeEach(() => {
    useDriveStore.setState({ drives: [], currentDriveId: null, isLoading: false, lastFetched: Date.now() });
    useFavorites.setState({ driveIds: new Set(), pageIds: new Set(), favorites: [], isSynced: true, isLoading: false });
  });

  test('opening with a mouse', () => {
    const search = open(false);
    assert({
      given: 'a fine pointer',
      should: 'focus the search, ready to type',
      actual: document.activeElement === search,
      expected: true,
    });
  });

  test('opening on touch', () => {
    open(true);
    assert({
      given: 'a touch device',
      should: 'focus the dialog, not the search, so no keyboard opens',
      actual: document.activeElement === screen.getByRole('dialog'),
      expected: true,
    });
  });

  test('scrolling the drives', () => {
    const onOpenChange = vi.fn();
    const search = open(true, onOpenChange);
    const list = screen.getByRole('listbox');
    search.focus();
    fireEvent.change(search, { target: { value: 'road' } });
    fireEvent.scroll(list);
    const afterOwnScroll = document.activeElement === search;
    fireEvent.touchMove(list, { touches: [{ clientX: 10, clientY: 10 }], changedTouches: [{ clientX: 10, clientY: 10 }] });
    assert({
      given: 'the search focused, then the list scrolled by cmdk, then dragged by a finger',
      should: 'keep the keyboard for the first and dismiss it for the second, with the picker open and the search text kept',
      actual: { afterOwnScroll, afterDrag: document.activeElement === search, closed: onOpenChange.mock.calls.length > 0, text: (search as HTMLInputElement).value },
      expected: { afterOwnScroll: true, afterDrag: false, closed: false, text: 'road' },
    });
  });

  test.each([true, false])('the agents drive picker (touch: %s)', (coarse) => {
    pointer.coarse = coarse;
    const onOpenChange = vi.fn();
    render(<DrivePickerDialog open onOpenChange={onOpenChange} onPick={vi.fn()} />);
    const search = screen.getByPlaceholderText('Search drives…');
    const focusedOnOpen = document.activeElement === search;
    search.focus();
    const at = [{ clientX: 10, clientY: 10 }];
    fireEvent.touchMove(screen.getByRole('listbox'), { touches: at, changedTouches: at });
    assert({
      given: `the "Choose a drive" picker, ${coarse ? 'on touch' : 'with a mouse'}`,
      should: 'focus its search on open only with a mouse, and drop it on a drag without closing',
      actual: { focusedOnOpen, afterDrag: document.activeElement === search, closed: onOpenChange.mock.calls.length > 0 },
      expected: { focusedOnOpen: !coarse, afterDrag: false, closed: false },
    });
  });
});
