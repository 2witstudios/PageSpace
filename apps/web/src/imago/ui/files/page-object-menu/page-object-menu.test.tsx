// @vitest-environment jsdom
import Link from '@/imago/routing/link';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ObjectMenuRow } from '../../components/object-menu/object-menu-row';

const state = vi.hoisted(() => ({
  toolsMounted: vi.fn(),
  openQuickCreate: vi.fn(),
}));

vi.mock('../page-actions/page-actions', () => ({
  PageActionsMenu: ({
    open,
    onOpenChange,
    onDialog,
    surface,
    triggerLabel,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onDialog: (dialog: string) => void;
    surface: string;
    triggerLabel: string;
  }) => (
    <>
      <button type="button" aria-label={triggerLabel} onClick={() => onOpenChange(!open)}>
        …
      </button>
      {open ? (
        <div role="menu" aria-label={`${surface} menu`}>
          <button type="button" role="menuitem" onClick={() => onDialog('rename')}>
            Rename
          </button>
          <button type="button" role="menuitem" onClick={() => onDialog('add-child')}>
            Add child page
          </button>
        </div>
      ) : null}
    </>
  ),
}));
vi.mock('../page-tools/page-tools', () => ({
  usePageTools: (pageId: string) => {
    state.toolsMounted(pageId);
    return { menu: {}, element: <p>tools for {pageId}</p> };
  },
}));
vi.mock('../page-head/page-head-dialogs', () => ({
  PageHeadDialogs: ({ dialog }: { dialog: string | null }) => (dialog === null ? null : <p>{dialog} dialog</p>),
  openAddChild: state.openQuickCreate,
}));

import { PageObjectMenu } from './page-object-menu';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const renderRow = () =>
  render(
    <ObjectMenuRow as="li">
      <Link href="/d1/files/plan">Plan</Link>
      <PageObjectMenu driveId="d1" pageId="plan" title="Plan" />
    </ObjectMenuRow>,
  );

describe('PageObjectMenu (IMX-6.1, 6.3)', () => {
  it('is only a ⋯ until opened: no page tools load per row', () => {
    renderRow();
    expect(screen.getByRole('button', { name: 'Actions for Plan' })).toBeTruthy();
    expect(state.toolsMounted).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens the row surface of the page menu from its ⋯, and mounts the page tools', () => {
    renderRow();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Plan' }));
    expect(screen.getByRole('menu', { name: 'row menu' })).toBeTruthy();
    expect(state.toolsMounted).toHaveBeenCalledWith('plan');
    expect(screen.getByText('tools for plan')).toBeTruthy();
  });

  it('opens from a right-click on its row', () => {
    renderRow();
    fireEvent.contextMenu(screen.getByRole('link', { name: 'Plan' }));
    expect(screen.getByRole('menu', { name: 'row menu' })).toBeTruthy();
  });

  it('opens from Shift+F10 on its row', () => {
    renderRow();
    fireEvent.keyDown(screen.getByRole('link', { name: 'Plan' }), { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menu', { name: 'row menu' })).toBeTruthy();
  });

  it('opens the dialog an item asks for, and keeps it after the menu closes', async () => {
    renderRow();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Plan' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Plan' }));
    await waitFor(() => expect(screen.getByText('rename dialog')).toBeTruthy());
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens the create palette in the row’s drive for Add child page', () => {
    renderRow();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Plan' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add child page' }));
    expect(state.openQuickCreate).toHaveBeenCalledWith('plan', 'd1');
  });
});
