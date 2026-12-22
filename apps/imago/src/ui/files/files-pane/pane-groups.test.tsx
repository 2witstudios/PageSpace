// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../frame/list-pane/sidebar-controls', () => ({ useSidebarControl: () => [true, () => {}] }));
vi.mock('../page-object-menu/page-object-menu', async () => {
  const { useRowMenuState } = await import('../../components/object-menu/object-menu-row');
  return {
    PageObjectMenu: ({ driveId, pageId, title }: { driveId: string; pageId: string; title: string }) => {
      const { open, setOpen } = useRowMenuState();
      return (
        <>
          <button type="button" aria-label={`Actions for ${title}`} onClick={() => setOpen(true)} />
          {open ? <div role="menu" aria-label={`page menu ${driveId}/${pageId}`} /> : null}
        </>
      );
    },
  };
});

import { PaneRow } from './pane-groups';

afterEach(cleanup);

describe('PaneRow: a favorite or recent offers the page menu (IMX-6.3)', () => {
  it('has a ⋯ beside its link, not inside it', () => {
    render(<PaneRow driveId="d1" pageId="plan" href="/d1/files/plan" title="Plan" type="DOCUMENT" current />);
    const link = screen.getByRole('link', { name: /Plan/ });
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(link.querySelector('button')).toBeNull();
    expect(screen.getByRole('button', { name: 'Actions for Plan' })).toBeTruthy();
  });

  it('opens the page menu on a right-click and on the menu key', () => {
    render(<PaneRow driveId="d1" pageId="plan" href="/d1/files/plan" title="Plan" type="DOCUMENT" current={false} />);
    fireEvent.contextMenu(screen.getByRole('link', { name: /Plan/ }));
    expect(screen.getByRole('menu', { name: 'page menu d1/plan' })).toBeTruthy();
    cleanup();
    render(<PaneRow driveId="d1" pageId="plan" href="/d1/files/plan" title="Plan" type="DOCUMENT" current={false} />);
    fireEvent.keyDown(screen.getByRole('link', { name: /Plan/ }), { key: 'ContextMenu' });
    expect(screen.getByRole('menu', { name: 'page menu d1/plan' })).toBeTruthy();
  });

  it('names a channel with its # in the menu trigger too', () => {
    render(<PaneRow driveId="d1" pageId="c1" href="/d1/files/c1" title="general" type="CHANNEL" current={false} />);
    expect(screen.getByRole('button', { name: 'Actions for #general' })).toBeTruthy();
  });
});
