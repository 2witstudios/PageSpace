// @vitest-environment jsdom
import '@/test/imago-setup';
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { DragEndEvent } from '@dnd-kit/core';
import type { TaskItem } from '@/components/layout/middle-content/page-views/task-list/task-list-types';

/**
 * The list's refreshes and reorder over real SWR and the real editing store. Only the network,
 * the socket and the pointer sensor are stand-ins: a drag is its onDragEnd event.
 */

const { net, dnd, socket } = vi.hoisted(() => ({
  net: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
  dnd: { onDragEnd: undefined as ((event: DragEndEvent) => void) | undefined },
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
vi.mock('@dnd-kit/core', async (original) => ({
  ...(await original<typeof import('@dnd-kit/core')>()),
  DndContext: ({ children, onDragEnd }: { children: React.ReactNode; onDragEnd: (event: DragEndEvent) => void }) => {
    dnd.onDragEnd = onDragEnd;
    return <>{children}</>;
  },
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

import { toast } from 'sonner';
import { useEditingStore } from '@/stores/useEditingStore';
import TaskListView from '@/components/layout/middle-content/page-views/task-list/TaskListView';

const task = (id: string, position: number): TaskItem => ({
  id, userId: 'u1', assigneeId: null, assigneeAgentId: null, pageId: `p-${id}`, title: `Task ${id}`,
  status: 'pending', priority: 'medium', position, dueDate: null, completedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  page: { id: `p-${id}`, type: 'TASK_LIST', isTrashed: false, position },
});

let serverTasks: TaskItem[] = [];
const listReads = () => net.get.mock.calls.filter(([url]) => String(url).startsWith('/api/pages/list/tasks')).length;
const shownOrder = () => Array.from(screen.getByRole('treegrid').querySelectorAll('[data-task-id]'))
  .map((row) => row.getAttribute('data-task-id')).join('');
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const startTyping = () => act(() => useEditingStore.getState().startEditing('elsewhere', 'document'));
const stopTyping = () => act(() => useEditingStore.getState().endEditing('elsewhere'));
const drag = (id: string, over: string) =>
  act(async () => { dnd.onDragEnd?.({ active: { id }, over: { id: over } } as unknown as DragEndEvent); });
const receive = (event: string, payload?: unknown) => act(async () => { socket.handlers.get(event)?.(payload); });

const heldPatch = () => {
  let refuse!: () => void;
  let accept!: () => void;
  net.patch.mockReturnValueOnce(new Promise((resolve, reject) => {
    refuse = () => reject(new Error('refused'));
    accept = () => resolve({});
  }));
  return { refuse: () => act(async () => refuse()), accept: () => act(async () => accept()) };
};

const page = { id: 'list', driveId: 'd1', title: 'List', type: 'TASK_LIST', content: '', contentRevision: 0 } as unknown as
  React.ComponentProps<typeof TaskListView>['page'];

const open = async () => {
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <TaskListView page={page} />
    </SWRConfig>,
  );
  await waitFor(() => expect(shownOrder()).toBe('abcd'));
  await settle();
  net.get.mockClear();
};

describe('TaskListView refreshes while something is being edited', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    net.patch.mockReset();
    net.post.mockReset().mockResolvedValue({});
    net.del.mockReset().mockResolvedValue({});
    useEditingStore.getState().clearAllSessions();
    serverTasks = [task('a', 1), task('b', 2), task('c', 3), task('d', 4)];
    net.get.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => (String(url).startsWith('/api/pages/list/tasks')
        ? {
            taskList: { id: 'tl', title: 'List', description: null, status: 'pending', updatedAt: '' },
            statusConfigs: [], tasks: serverTasks, hasMore: false,
          }
        : { task: null, listPageId: null, statusConfigs: [] }),
    }));
  });

  it('returns a refused reorder to the previous order at once, says so, and refreshes later', async () => {
    await open();
    startTyping();
    const save = heldPatch();
    await drag('d', 'a');
    expect(shownOrder()).toBe('dabc');

    await save.refuse();

    expect(shownOrder()).toBe('abcd');
    expect(toast.error).toHaveBeenCalledWith('Failed to reorder task');
    expect(listReads()).toBe(0);

    stopTyping();
    await settle();
    expect(listReads()).toBe(1);
  });

  it('undoes only the refused drag when a second task was dragged since', async () => {
    await open();
    startTyping();
    const first = heldPatch();
    const second = heldPatch();
    await drag('d', 'a');
    await drag('c', 'd');
    expect(shownOrder()).toBe('cdab');

    await first.refuse();
    expect(shownOrder()).toBe('cabd');
    await second.accept();
    expect(shownOrder()).toBe('cabd');
  });

  it('returns a task to its first place when two drags of it are both refused', async () => {
    await open();
    startTyping();
    const first = heldPatch();
    const second = heldPatch();
    await drag('d', 'a');
    await drag('d', 'b');
    await first.refuse();
    expect(shownOrder()).toBe('abdc');
    await second.refuse();
    expect(shownOrder()).toBe('abcd');
  });

  it('keeps a task that arrived between the drag and its refusal', async () => {
    await open();
    const save = heldPatch();
    await drag('d', 'a');
    // Someone else's task lands, in a read that already has this drag's position.
    serverTasks = [{ ...task('d', 0) }, task('a', 1), task('b', 2), task('c', 3), task('e', 5)];
    await receive('task:task_added');
    await waitFor(() => expect(shownOrder()).toBe('dabce'));

    startTyping();
    await save.refuse();
    expect(shownOrder()).toBe('abcde');
  });

  it.each([
    ['a socket event', () => receive('task:task_added')],
    ['a reorder', async () => { net.patch.mockResolvedValueOnce({}); await drag('d', 'a'); }],
    ['a create', async () => {
      const input = screen.getAllByPlaceholderText(/add.*task/i)[0];
      fireEvent.change(input, { target: { value: 'New' } });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(net.post).toHaveBeenCalledTimes(1);
    }],
    ['a delete', async () => {
      const row = screen.getByRole('treegrid').querySelector('[data-task-id="a"]') as HTMLElement;
      fireEvent.contextMenu(row);
      await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: /delete/i })); });
      expect(net.del).toHaveBeenCalledTimes(1);
    }],
  ])('holds the refresh after %s until editing ends, then runs it once', async (_name, change) => {
    await open();
    startTyping();
    await change();
    await receive('task:task_deleted');
    await settle();
    expect(listReads()).toBe(0);

    serverTasks = [task('z', 9)];
    stopTyping();
    await waitFor(() => expect(shownOrder()).toBe('z'));
    await settle();
    expect(listReads()).toBe(1);

    startTyping();
    stopTyping();
    await settle();
    expect(listReads()).toBe(1);
  });
});
