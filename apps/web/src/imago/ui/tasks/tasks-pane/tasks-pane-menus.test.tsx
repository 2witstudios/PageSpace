// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

vi.mock('../../files/page-object-menu/page-object-menu', async () => {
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

import { renderTaskGlance, renderTaskListRow, renderTaskViews } from './tasks-pane.render';
import { renderTaskSiblings } from './task-siblings.render';
import type { GroundRow } from '../tasks-ground/ground-rows';

afterEach(cleanup);

const show = (node: ReactNode) => render(<ul>{node}</ul>);

const glanceRow = { id: 't1', title: 'Ship it', pageId: 'task-page', driveId: 'd2', due: 'Today', dueTone: 'due' } as unknown as GroundRow;

describe('tasks pane rows offer the page menu (IMX-6.3)', () => {
  it('a task list row: its ⋯, and a right-click on its link opens the list page menu', () => {
    show(renderTaskListRow({ driveId: 'd1', pageId: 'l1', href: '/d1/tasks/l1', title: 'Launch', selected: false, progress: undefined, meta: '' }));
    expect(screen.getByRole('button', { name: 'Actions for Launch' })).toBeTruthy();
    fireEvent.contextMenu(screen.getByRole('link', { name: /Launch/ }));
    expect(screen.getByRole('menu', { name: 'page menu d1/l1' })).toBeTruthy();
  });

  it('the list row keeps its link as the main control, with no button inside the link', () => {
    show(renderTaskListRow({ driveId: 'd1', pageId: 'l1', href: '/d1/tasks/l1', title: 'Launch', selected: true, progress: { done: 1, total: 2 }, meta: '' }));
    const link = screen.getByRole('link', { name: /Launch/ });
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(link.querySelector('button')).toBeNull();
  });

  it('a Needs attention row opens its task page menu from Shift+F10, in the task drive', () => {
    render(renderTaskGlance({ rows: [glanceRow], more: 0, moreHref: '/x' }));
    expect(screen.getByRole('button', { name: 'Actions for Ship it' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('link', { name: /Ship it/ }), { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menu', { name: 'page menu d2/task-page' })).toBeTruthy();
  });

  it('a smart view is not a page: it has no page menu', () => {
    render(
      renderTaskViews({
        views: [{ id: 'assigned', label: 'Assigned to me', dotClass: 'bg-accent', warn: false, count: 2, selected: false, href: '/v' } as never],
      }),
    );
    expect(screen.queryByRole('button', { name: /Actions for/ })).toBeNull();
  });

  it('a sibling task row opens its page menu', () => {
    render(
      renderTaskSiblings({
        driveId: 'd1',
        listHref: '/d1/tasks/l1',
        listTitle: 'Launch',
        progress: { done: 0, total: 1 },
        groups: [{ name: 'To Do', rows: [{ pageId: 'p9', href: '/d1/tasks/p9', title: 'Write copy', group: 'todo', due: '', current: true }] }],
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Write copy' }));
    expect(screen.getByRole('menu', { name: 'page menu d1/p9' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Write copy/ }).getAttribute('aria-current')).toBe('page');
  });
});
