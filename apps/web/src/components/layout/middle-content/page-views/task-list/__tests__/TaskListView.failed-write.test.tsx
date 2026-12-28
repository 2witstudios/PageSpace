// @vitest-environment jsdom
import '@/test/imago-setup';
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { TaskItem, TaskStatusConfig } from '@/components/layout/middle-content/page-views/task-list/task-list-types';

/**
 * The refetch that repairs a row after a failed edit, over real SWR and the real editing store,
 * for the viewed list and for an expanded task's own list. Only the network and the socket are
 * stand-ins.
 *
 * Three clicks on one checkbox overlap, so the last one paints over a guess and has no honest
 * local undo. When all three are refused the row stays wrong until the server is asked again.
 */

const { net, socket } = vi.hoisted(() => ({
  net: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
  socket: {
    handlers: new Map<string, (payload?: unknown) => void>(),
    emit: () => {},
    on(event: string, handler: (payload?: unknown) => void) { socket.handlers.set(event, handler); },
    off(event: string) { socket.handlers.delete(event); },
  },
}));

vi.mock('@/lib/auth/auth-fetch', async (original) => ({
  ...(await original<typeof import('@/lib/auth/auth-fetch')>()),
  fetchWithAuth: net.get, post: net.post, patch: net.patch, del: net.del,
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/hooks/usePermissions', () => ({
  usePermissions: () => ({ permissions: { canEdit: true } }),
  canManageDrive: () => false,
}));
vi.mock('@/stores/useSocketStore', () => ({
  useSocketStore: (select: (s: unknown) => unknown) => select({ socket, connectionStatus: 'connected', connect: () => {} }),
}));
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => null }));
vi.mock('@/components/layout/middle-content/page-views/task-list/TaskListHeader', () => ({ TaskListHeader: () => null }));
vi.mock('@/components/layout/middle-content/page-views/task-list/TaskListDescription', () => ({ TaskListDescriptionContent: () => null }));
vi.mock('@/components/layout/middle-content/page-views/task-list/TaskDocumentRow', () => ({ TaskDocumentRow: () => null }));
vi.mock('@/components/layout/middle-content/page-views/task-list/MultiAssigneeSelect', () => ({ MultiAssigneeSelect: () => null }));

import { useEditingStore } from '@/stores/useEditingStore';
import { useLayoutStore } from '@/stores/useLayoutStore';
import TaskListView from '@/components/layout/middle-content/page-views/task-list/TaskListView';

const CONFIGS: TaskStatusConfig[] = [
  { id: 'c1', taskListId: 'l', name: 'To Do', slug: 'pending', color: 'x', group: 'todo', position: 0 },
  { id: 'c2', taskListId: 'l', name: 'Doing', slug: 'in_progress', color: 'x', group: 'in_progress', position: 1 },
  { id: 'c3', taskListId: 'l', name: 'Done', slug: 'completed', color: 'x', group: 'done', position: 2 },
];

const task = (id: string, over: Partial<TaskItem> = {}): TaskItem => ({
  id, userId: 'u1', assigneeId: null, assigneeAgentId: null, pageId: `p-${id}`, title: `Task ${id}`,
  status: 'pending', priority: 'medium', position: 1, dueDate: null, completedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  page: { id: `p-${id}`, type: 'TASK_LIST', isTrashed: false, position: 1 },
  ...over,
});

const reads = (listPageId: string) =>
  net.get.mock.calls.filter(([url]) => String(url).startsWith(`/api/pages/${listPageId}/tasks`)).length;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const startTyping = () => act(() => useEditingStore.getState().startEditing('elsewhere', 'document'));
const stopTyping = () => act(() => useEditingStore.getState().endEditing('elsewhere'));

const rowOf = (id: string) => screen.getByRole('treegrid').querySelector(`[data-task-id="${id}"]`)
  ?? screen.getAllByRole('checkbox', { name: new RegExp(`(Complete|Reopen) Task ${id}$`) })
    .map((box) => box.closest('[role="treegrid"] tr')).find(Boolean)!;
const checkbox = (id: string) => rowOf(id).querySelector('[role="checkbox"]') as HTMLElement;
const shownDone = (id: string) => checkbox(id).getAttribute('aria-checked') === 'true';
const toggle = (id: string) => act(async () => { fireEvent.click(checkbox(id)); });
const expander = (id: string, verb: 'Expand' | 'Collapse') =>
  rowOf(id).querySelector(`[aria-label="${verb} Task ${id}"]`) as HTMLElement;

const holdPatches = () => {
  const open: { accept: (value: unknown) => void; refuse: (error: unknown) => void }[] = [];
  net.patch.mockImplementation(() => new Promise((resolve, reject) => {
    open.push({ accept: resolve, refuse: reject });
  }));
  return {
    refuse: (index: number, status = 500) =>
      act(async () => { open[index].refuse(Object.assign(new Error('refused'), { status, body: {} })); }),
    accept: (index: number, value: unknown) => act(async () => { open[index].accept(value); }),
  };
};

/** Leaves `id` shown as done although the server refused every write. */
const failOverlappingWrites = async (id: string, status = 500) => {
  const writes = holdPatches();
  await toggle(id);
  await toggle(id);
  await toggle(id);
  await writes.refuse(0, status);
  await writes.refuse(1, status);
  await writes.refuse(2, status);
};

const page = { id: 'list', driveId: 'd1', title: 'List', type: 'TASK_LIST', content: '', contentRevision: 0 } as unknown as
  React.ComponentProps<typeof TaskListView>['page'];

/** Task `a` has one sub-task, `kid`, shown from the list of `a`'s own page. */
const open = async () => {
  const view = render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <TaskListView page={page} />
    </SWRConfig>,
  );
  await waitFor(() => expect(rowOf('a')).toBeTruthy());
  await act(async () => { fireEvent.click(expander('a', 'Expand')); });
  await waitFor(() => expect(checkbox('kid')).toBeTruthy());
  await settle();
  net.get.mockClear();
  return view;
};

const CASES = [
  ['the viewed list', 'b', 'list'],
  ['an expanded task', 'kid', 'p-a'],
] as const;

describe('the refetch after a failed task edit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    net.patch.mockReset();
    useEditingStore.getState().clearAllSessions();
    // The default filter hides a row as soon as it is shown as done.
    useLayoutStore.getState().setTaskListPageFilter('list', 'all');
    net.get.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => ({
        taskList: { id: 'tl', title: 'List', description: null, status: 'pending', updatedAt: '' },
        statusConfigs: CONFIGS, hasMore: false,
        tasks: String(url).startsWith('/api/pages/p-a/tasks')
          ? [task('kid')]
          : [task('a', { subTaskCount: 1 }), task('b'), task('c')],
      }),
    }));
  });

  describe.each(CASES)('in %s', (_name, id, listPageId) => {
    it('waits for editing to end, then runs once and corrects the row', async () => {
      await open();
      startTyping();
      await failOverlappingWrites(id);
      await settle();
      expect(shownDone(id)).toBe(true);
      expect(reads(listPageId)).toBe(0);

      stopTyping();
      await waitFor(() => expect(shownDone(id)).toBe(false));
      await settle();
      expect(reads(listPageId)).toBe(1);

      startTyping();
      stopTyping();
      await settle();
      expect(reads(listPageId)).toBe(1);
    });

    it('runs once after a revision conflict too', async () => {
      await open();
      startTyping();
      await failOverlappingWrites(id, 409);
      await settle();
      expect(reads(listPageId)).toBe(0);

      stopTyping();
      await waitFor(() => expect(shownDone(id)).toBe(false));
      await settle();
      expect(reads(listPageId)).toBe(1);
    });

    it('runs at once when nothing is being edited', async () => {
      await open();
      const writes = holdPatches();
      await toggle(id);
      await writes.refuse(0);
      expect(reads(listPageId)).toBe(1);
      await settle();
      expect(shownDone(id)).toBe(false);
      expect(reads(listPageId)).toBe(1);
    });

    it('waits for a write still open when editing ends', async () => {
      await open();
      startTyping();
      await failOverlappingWrites(id);
      const later = holdPatches();
      await toggle('c');

      stopTyping();
      await settle();
      expect(reads(listPageId)).toBe(0);
      expect(shownDone('c')).toBe(true);

      await later.accept(0, { ...task('c'), status: 'completed', completedAt: 'now', updatedAt: 'u2' });
      await waitFor(() => expect(shownDone(id)).toBe(false));
      expect(reads(listPageId)).toBe(1);
    });

    it('is dropped when the view closes', async () => {
      const view = await open();
      startTyping();
      await failOverlappingWrites(id);
      view.unmount();
      stopTyping();
      await settle();
      expect(reads(listPageId)).toBe(0);
    });
  });

  it('corrects a sub-task when its parent is closed and opened again', async () => {
    await open();
    startTyping();
    await failOverlappingWrites('kid');
    await act(async () => { fireEvent.click(expander('a', 'Collapse')); });
    stopTyping();
    await settle();
    expect(reads('p-a')).toBe(0);

    await act(async () => { fireEvent.click(expander('a', 'Expand')); });
    await waitFor(() => expect(shownDone('kid')).toBe(false));
    expect(reads('p-a')).toBe(1);
  });

  it("holds the refresh for someone else's edit that arrived during a write", async () => {
    await open();
    startTyping();
    const writes = holdPatches();
    await toggle('kid');
    await act(async () => {
      socket.handlers.get('task:task_updated')?.({ taskId: 'kid', userId: 'u1', data: { updatedAt: 'theirs' } });
    });
    await writes.accept(0, { ...task('kid'), status: 'completed', completedAt: 'now', updatedAt: 'ours' });
    await settle();
    expect([reads('list'), reads('p-a')]).toEqual([0, 0]);

    stopTyping();
    await settle();
    expect([reads('list'), reads('p-a')]).toEqual([1, 1]);
  });
});
