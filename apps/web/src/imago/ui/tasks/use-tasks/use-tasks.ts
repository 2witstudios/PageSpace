'use client';

// What every Tasks surface reads and writes: a drive's task lists, a list's
// statuses, and a list's whole task tree with the edits PageSpace allows.
//
// A write is applied to the tree first, by the same pure edit a view would
// reason with, so a refusal the server would give (a parent with open
// subtasks, a blank title, a sixth level) is answered without a request. An
// accepted edit shows at once, is sent through the imago client (session and
// CSRF), rolls back if the server refuses after all, and the tree is then
// revalidated from the server either way.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useSWR, { useSWRConfig, type KeyedMutator } from 'swr';
import { noticeStillPublished } from '@/lib/canvas/still-published-notice';
import { useApiClient } from '@/imago/api/swr-provider';
import { ApiError } from '@/imago/api/errors';
import type { ApiClient } from '@/imago/api/client';
import type { Assignee, DriveTaskResponse, DriveTasksResponse, DueDateFilter, StatusGroupFilter, TaskList } from '../task-model/task';
import { assigneesOf, statusesFrom } from '../task-model/from-api';
import { editedTasks, type DriveTaskEdit } from './drive-task-edit';
import { dueNotBeforeStart } from '../task-detail/due-date';
import { taskViews, type TaskViewId } from '../task-views/task-views';
import { doneStatus, locate, openStatus, type TaskLocation } from '../task-tree/task-tree';
import {
  addTask,
  moveTask,
  removeTask,
  setAssignees,
  setStatus,
  setWipLimit,
  toggledAssignees,
  toggledStatus,
  settledPatch,
  updateTask,
  type TaskPatch,
} from '../task-edit/task-edit';
import {
  createTask,
  deleteTask,
  fetchAssignable,
  fetchDriveTaskCount,
  fetchDriveTasks,
  fetchEveryDriveTask,
  fetchDriveTaskLists,
  fetchPageContent,
  fetchPagePermissions,
  fetchPageTrail,
  fetchPageActivity,
  fetchTaskStatuses,
  fetchTaskTriggers,
  loadTaskTree,
  reorderTasks,
  setTaskAssignees,
  setTaskStatus,
  updateStatuses,
  updateTask as patchTask,
  type CreateTaskInput,
  type TaskAddress,
} from '../task-api/task-api';

/** A drive's task lists, for the list pane. */
export const useDriveTaskLists = (driveId: string | null) => {
  const client = useApiClient();
  const { data, error, isLoading, mutate } = useSWR(
    driveId === null ? null : (['imago:drive-task-lists', driveId] as const),
    ([, id]) => fetchDriveTaskLists(client, id),
  );
  /** Void action: asks the server again after a failure. */
  const retry = useCallback(() => void mutate(), [mutate]);
  return { lists: data, error: error as unknown, isLoading, retry };
};

/**
 * Whether the viewer may edit a page: undefined until the server says, and
 * false if it cannot be asked. Anything that saves on its own, deletes or
 * adds waits for a definite true, so nothing is typed into a field the
 * server would refuse; a field edited one click at a time may show while it
 * is undefined, the server refusing (and the edit rolling back) if it must.
 */
export const usePageEditable = (pageId: string): boolean | undefined => {
  const client = useApiClient();
  const { data, error } = useSWR(['imago:page-permissions', pageId] as const, ([, id]) => fetchPagePermissions(client, id));
  return error === undefined ? data?.canEdit : false;
};

/** Who can be put on the drive's tasks, for the assignee picker. */
export const useAssignable = (driveId: string) => {
  const client = useApiClient();
  const { data, error } = useSWR(['imago:assignable', driveId] as const, ([, id]) => fetchAssignable(client, id));
  return { assignable: data, error: error as unknown };
};

/** Where a page sits in its drive; null asks nothing. */
export const usePageTrail = (pageId: string | null) => {
  const client = useApiClient();
  const { data, error, mutate } = useSWR(pageId === null ? null : (['imago:page-trail', pageId] as const), ([, id]) =>
    fetchPageTrail(client, id),
  );
  /** Void action: asks the server again after a failure. */
  const retry = useCallback(() => void mutate(), [mutate]);
  return { trail: data, error: error as unknown, retry };
};

/**
 * A task's description, read once: the editor owns it after that, so a
 * revalidation never replaces what is being typed. `isReadAnew` asks the
 * server first, even when it was read before.
 */
export const usePageContent = (pageId: string, { isReadAnew = false }: { readonly isReadAnew?: boolean } = {}) => {
  const client = useApiClient();
  const { data, error, mutate } = useSWR(
    ['imago:page-content', pageId] as const,
    ([, id]) => fetchPageContent(client, id),
    { revalidateOnFocus: false, revalidateOnReconnect: false, revalidateIfStale: false },
  );
  const [hasReadAnew, setHasReadAnew] = useState(false);
  useEffect(() => {
    if (isReadAnew) void mutate().finally(() => setHasReadAnew(true));
  }, [isReadAnew, mutate]);
  const isKnown = !isReadAnew || (hasReadAnew && error === undefined);
  return { content: isKnown ? data : undefined, error: error as unknown };
};

/** A list's own statuses, read without GET /tasks' lazy writes. */
export const useTaskStatuses = (pageId: string | null) => {
  const client = useApiClient();
  const { data, error, isLoading } = useSWR(
    pageId === null ? null : (['imago:task-statuses', pageId] as const),
    ([, id]) => fetchTaskStatuses(client, id),
  );
  return { statuses: data, error: error as unknown, isLoading };
};

/**
 * A task's agent triggers. `forbidden` is a viewer who cannot edit the list:
 * the automations are hidden for them, not reported as an error.
 */
export const useTaskTriggers = (taskId: string | null) => {
  const client = useApiClient();
  const { data, error, isLoading, mutate } = useSWR(
    taskId === null ? null : (['imago:task-triggers', taskId] as const),
    ([, id]) => fetchTaskTriggers(client, id),
  );
  const forbidden = error instanceof ApiError && error.status === 403;
  /** Void action: asks the server again, e.g. after the dialog saved a trigger. */
  const reload = useCallback(() => void mutate(), [mutate]);
  return { triggers: data, forbidden, error: error as unknown, isLoading, reload };
};

/** A page's newest activity, as the detail's Activity section lists it. */
export const usePageActivity = (pageId: string | null) => {
  const client = useApiClient();
  const { data, error, isLoading } = useSWR(
    pageId === null ? null : (['imago:page-activity', pageId] as const),
    ([, id]) => fetchPageActivity(client, id),
  );
  return { activities: data, error: error as unknown, isLoading };
};

export type ActionResult = { readonly ok: true } | { readonly ok: false; readonly refusal: string };

export type TaskActions = {
  /** A new task in a list: the root list's page, or the page of the task it goes under. */
  readonly create: (listPageId: string, input: CreateTaskInput) => Promise<ActionResult>;
  readonly update: (taskId: string, patch: TaskPatch) => Promise<ActionResult>;
  readonly setStatus: (taskId: string, status: string) => Promise<ActionResult>;
  readonly toggleComplete: (taskId: string) => Promise<ActionResult>;
  readonly setAssignees: (taskId: string, assignees: readonly Assignee[]) => Promise<ActionResult>;
  readonly toggleAssignee: (taskId: string, assignee: Assignee) => Promise<ActionResult>;
  readonly remove: (taskId: string) => Promise<ActionResult>;
  /** Moves a task to an index among its siblings. */
  readonly move: (taskId: string, toIndex: number) => Promise<ActionResult>;
  /**
   * One Board drop as one edit: any of a new status, a lane's field
   * (priority, or who is on the task) and a place among its siblings. Every
   * part is worked out on the tree first, so a refusal (a parent with open
   * subtasks dropped into Done) sends nothing; the tree shows the whole move
   * at once, the parts are saved in that order, and the tree is read back
   * once at the end.
   */
  readonly moveTo: (taskId: string, move: TaskMove) => Promise<ActionResult>;
  /** Sets (or, with null, clears) a status's work-in-progress limit on the root list. */
  readonly setWipLimit: (slug: string, wipLimit: number | null) => Promise<ActionResult>;
};

/** What one Board drop changes; any part may be left out. */
export type TaskMove = {
  readonly status?: string;
  readonly patch?: TaskPatch;
  readonly assignees?: readonly Assignee[];
  readonly index?: number;
};

/** A write worked out against the tree: refused, or the new tree and the request that saves it. */
type Plan = { readonly refusal: string } | { readonly list: TaskList; readonly send: () => Promise<unknown> };

const NOT_FOUND = 'Task not found';
const LOADING = 'Task list is still loading';
const OFFLINE = 'Could not reach PageSpace';

const now = () => new Date().toISOString();

const createActions = (
  client: ApiClient,
  current: () => TaskList | undefined,
  mutate: KeyedMutator<TaskList>,
): TaskActions => {
  let minted = 0;

  /**
   * Plans each step on the tree the step before left, so a later step sees
   * the earlier ones; any refusal sends nothing. The requests then go one
   * after another, under one optimistic tree and one read-back.
   */
  const runAll = async (steps: readonly ((tree: TaskList) => Plan)[]): Promise<ActionResult> => {
    const tree = current();
    if (tree === undefined) return { ok: false, refusal: LOADING };
    let working = tree;
    const sends: (() => Promise<unknown>)[] = [];
    for (const step of steps) {
      const planned = step(working);
      if ('refusal' in planned) return { ok: false, refusal: planned.refusal };
      working = planned.list;
      sends.push(planned.send);
    }
    if (sends.length === 0) return { ok: true };
    let result: ActionResult = { ok: true };
    try {
      await mutate(
        async () => {
          for (const send of sends) await send();
          return undefined;
        },
        { optimisticData: working, rollbackOnError: true, populateCache: false, revalidate: false },
      );
    } catch (error) {
      result = { ok: false, refusal: error instanceof ApiError ? error.message : OFFLINE };
    }
    // Saved or refused, the server now has the last word on the tree.
    await mutate();
    return result;
  };

  const run = (plan: (tree: TaskList) => Plan): Promise<ActionResult> => runAll([plan]);

  /** A write to one task, addressed to the list that holds it. */
  const onTask =
    (taskId: string, plan: (tree: TaskList, at: TaskAddress, found: TaskLocation) => Plan) =>
    (tree: TaskList): Plan => {
      const found = locate(tree, taskId);
      if (found === undefined) return { refusal: NOT_FOUND };
      if (found.task.homeList?.canEdit === false) return { refusal: 'You need edit permission in the home list.' };
      return plan(tree, { listPageId: found.task.homeList?.pageId ?? found.list.pageId, taskId }, found);
    };

  const outcome = (
    edited: { readonly list: TaskList; readonly refusal?: string },
    send: () => Promise<unknown>,
  ): Plan => (edited.refusal === undefined ? { list: edited.list, send } : { refusal: edited.refusal });

  const reorder = (taskId: string, toIndex: number) => (tree: TaskList): Plan => {
    const moved = moveTask(tree, taskId, toIndex);
    const order = moved.order;
    return order === null ? { refusal: NOT_FOUND } : { list: moved.list, send: () => reorderTasks(client, order) };
  };

  /** A field edit: the tree and the request both take the settled patch. */
  const edit = (taskId: string, patch: TaskPatch) =>
    onTask(taskId, (tree, at, found) => {
      const settled = settledPatch(found.task, patch);
      return outcome(updateTask(tree, taskId, settled), () => patchTask(client, at, settled));
    });

  const status = (taskId: string, slug: string) =>
    onTask(taskId, (tree, at) =>
      outcome(setStatus(tree, taskId, slug, now()), () => setTaskStatus(client, at, slug)),
    );

  const assignees = (taskId: string, next: (current: readonly Assignee[]) => readonly Assignee[]) =>
    onTask(taskId, (tree, at, found) => {
      // setAssignees and the request body (task-api assigneeIds) each keep every person or agent once.
      const chosen = next(found.task.assignees);
      return { list: setAssignees(tree, taskId, chosen), send: () => setTaskAssignees(client, at, chosen) };
    });

  return {
    create: (listPageId, input) =>
      run((tree) => {
        minted += 1;
        const draft = { ...input, listPageId, id: `pending-${minted}`, pageId: `pending-page-${minted}`, now: now() };
        return outcome(addTask(tree, draft), () => createTask(client, listPageId, input));
      }),
    update: (taskId, patch) => run(edit(taskId, patch)),
    setStatus: (taskId, slug) => run(status(taskId, slug)),
    toggleComplete: (taskId) =>
      run((tree) => {
        const slug = toggledStatus(tree, taskId);
        return slug === undefined ? { refusal: NOT_FOUND } : status(taskId, slug)(tree);
      }),
    setAssignees: (taskId, chosen) => run(assignees(taskId, () => chosen)),
    toggleAssignee: (taskId, assignee) =>
      run(assignees(taskId, (current) => toggledAssignees(current, assignee))),
    remove: (taskId) =>
      run(onTask(taskId, (tree, at, { task }) => task.homeList === undefined
        ? { list: removeTask(tree, taskId), send: async () => noticeStillPublished(await deleteTask(client, at), 'trash') }
        : { refusal: 'Use the link button to remove this placement.' })),
    move: (taskId, toIndex) => run(reorder(taskId, toIndex)),
    moveTo: (taskId, move) => {
      const tree = current();
      const task = tree === undefined ? undefined : locate(tree, taskId)?.task;
      const { status: slug, patch, assignees: chosen, index } = move;
      return runAll([
        // The status goes first: it is the part the server may refuse.
        ...(slug === undefined || slug === task?.status ? [] : [status(taskId, slug)]),
        ...(patch === undefined ? [] : [edit(taskId, patch)]),
        ...(chosen === undefined ? [] : [assignees(taskId, () => chosen)]),
        ...(index === undefined ? [] : [reorder(taskId, index)]),
      ]);
    },
    setWipLimit: (slug, wipLimit) =>
      run((tree) =>
        outcome(setWipLimit(tree, slug, wipLimit), async () => {
          // PUT writes every field of every row it is sent, so it is sent the
          // server's rows as they stand now, not this tab's copy: a rename or
          // reorder made elsewhere since is kept, and only this limit changes.
          const fresh = await fetchTaskStatuses(client, tree.pageId);
          return updateStatuses(
            client,
            tree.pageId,
            fresh.map(({ id, name, color, group, position, wipLimit: limit, slug: rowSlug }) => ({
              id,
              name,
              color,
              group,
              position,
              wipLimit: rowSlug === slug ? wipLimit : limit,
            })),
          );
        }),
      ),
  };
};

/**
 * A task list and every subtask under it (five levels), under the page title
 * the list pane knows it by, with the writes a view can make to it.
 */
export const useTaskList = (pageId: string | null, title: string) => {
  const client = useApiClient();
  const { data, error, isLoading, mutate } = useSWR(
    pageId === null ? null : (['imago:task-tree', pageId] as const),
    ([, id]) => loadTaskTree(client, id, title),
  );
  const list = useMemo(
    () => (data === undefined || data.title === title ? data : { ...data, title }),
    [data, title],
  );
  const latest = useRef(list);
  latest.current = list;
  const actions = useMemo(() => createActions(client, () => latest.current, mutate), [client, mutate]);
  /** Void action: asks the server again after a failure. */
  const retry = useCallback(() => void mutate(), [mutate]);
  return { list, error: error as unknown, isLoading, actions, retry };
};


/**
 * How many of the viewer's tasks each smart view holds, read from each view's
 * pagination.total. Undefined until every count has loaded. `allDrives` (Home,
 * the dashboard) counts across every drive rather than this one.
 */
export const useTaskViewCounts = (driveId: string | null, allDrives = false) => {
  const client = useApiClient();
  const { data, error } = useSWR(driveId === null ? null : (['imago:task-view-counts', allDrives ? null : driveId] as const), ([, id]) =>
    Promise.all(
      taskViews.map(async (view) => [view.id, await fetchDriveTaskCount(client, id, view.dueDateFilter)] as const),
    ).then((counts) => Object.fromEntries(counts) as Record<TaskViewId, number>),
  );
  return { counts: data, error: error as unknown };
};

/** The SWR reads an edit to a drive's task can change, this ground's own among them. */
const TASK_READS: ReadonlySet<unknown> = new Set(['imago:drive-tasks', 'imago:task-view-counts', 'imago:task-tree']);

/** The most rows the ground asks for in one request (the route's limit ceiling). */
const GROUND_PAGE_SIZE = 100;

/** How much of the route's answer a drive read takes: its first page, or every page up to the cap. */
export type DriveTaskPages = 'first' | 'every';

/**
 * The viewer's tasks in a drive, or with no drive across every drive (Home,
 * the dashboard): one status group, one due window (or none). The ground
 * reads the first page of the route's answer; Focus's "All lists" reads
 * every page, since its frontier would otherwise lose the older (often the
 * most overdue) rows.
 */
export const useDriveTasks = (
  driveId: string | null,
  statusGroup: StatusGroupFilter,
  dueDateFilter: DueDateFilter | undefined,
  pages: DriveTaskPages = 'first',
) => {
  const client = useApiClient();
  const query = { driveId, statusGroup, dueDateFilter, limit: GROUND_PAGE_SIZE };
  const { data, error, isLoading, mutate } = useSWR(['imago:drive-tasks', query, pages] as const, ([, q, read]) =>
    read === 'every' ? fetchEveryDriveTask(client, q) : fetchDriveTasks(client, q),
  );
  /** Void action: asks the server again after a failure. */
  const retry = useCallback(() => void mutate(), [mutate]);
  const { mutate: mutateAny } = useSWRConfig();
  const latest = useRef(data);
  latest.current = data;
  /**
   * Shows the edited rows at once, sends the request, rolls back if refused,
   * then asks again either way: this read, and every other task read on
   * screen (other grounds and glances, the view counts, open lists), since
   * an edit can move a task between them.
   */
  const save = useCallback(
    async (optimistic: DriveTasksResponse, request: () => Promise<unknown>): Promise<ActionResult> => {
      let result: ActionResult = { ok: true };
      try {
        await mutate(
          async () => {
            await request();
            return undefined;
          },
          { optimisticData: optimistic, rollbackOnError: true, populateCache: false, revalidate: false },
        );
      } catch (caught) {
        result = { ok: false, refusal: caught instanceof ApiError ? caught.message : OFFLINE };
      }
      await mutateAny((key) => Array.isArray(key) && TASK_READS.has(key[0]));
      return result;
    },
    [mutate, mutateAny],
  );
  /**
   * Ticks a row (or unticks it) in the list that holds it, by that list's
   * own statuses. The row shows its new state at once and the drive's rows
   * are asked again either way; a refusal (open subtasks) comes back in the
   * server's words.
   */
  const toggleComplete = useCallback(
    async (taskId: string): Promise<ActionResult> => {
      const response = latest.current;
      const row = response?.tasks.find((entry) => entry.id === taskId);
      if (response === undefined || row === undefined) return { ok: false, refusal: NOT_FOUND };
      const statuses = statusesFrom(response.statusConfigsByTaskList?.[row.taskListPageId] ?? []);
      const done = row.statusGroup === 'done';
      // With no statuses of its own, these fall back to PageSpace's 'pending' and 'completed'.
      const slug = done ? openStatus(statuses) : doneStatus(statuses);
      const next = statuses.find((status) => status.slug === slug);
      const optimistic: DriveTasksResponse = {
        ...response,
        tasks: response.tasks.map((entry) =>
          entry.id === taskId
            ? {
                ...entry,
                status: slug,
                statusGroup: next?.group ?? (done ? 'todo' : 'done'),
                statusLabel: next?.name ?? entry.statusLabel,
                completedAt: done ? null : now(),
              }
            : entry,
        ),
      };
      return save(optimistic, () => setTaskStatus(client, { listPageId: row.taskListPageId, taskId }, slug));
    },
    [client, save],
  );
  /**
   * An edit to one row from the ground or Needs attention (IMX-6.13): it shows at once, is
   * saved on the list that holds the task, and the rows are asked again either way.
   */
  const edit = useCallback(
    (taskId: string, change: (row: DriveTaskResponse) => DriveTaskEdit): Promise<ActionResult> => {
      const response = latest.current;
      const row = response?.tasks.find((entry) => entry.id === taskId);
      if (response === undefined || row === undefined) return Promise.resolve({ ok: false, refusal: NOT_FOUND });
      const at = { listPageId: row.taskListPageId, taskId };
      const next = change(row);
      return save(editedTasks(response, taskId, next), () =>
        next.kind === 'patch' ? patchTask(client, at, next.patch) : setTaskAssignees(client, at, next.assignees),
      );
    },
    [client, save],
  );
  /** Sets a row's priority or due date; a due on its start's own day takes the start's instant, as the tree's edits do. */
  const update = useCallback(
    (taskId: string, patch: TaskPatch) =>
      edit(taskId, (row) => ({
        kind: 'patch',
        patch: patch.dueDate === undefined || patch.dueDate === null ? patch : { ...patch, dueDate: dueNotBeforeStart(patch.dueDate, row.startDate ?? null) },
      })),
    [edit],
  );
  /** Puts a person or agent on a row's task, or takes them off. */
  const toggleAssignee = useCallback(
    (taskId: string, assignee: Assignee) =>
      edit(taskId, (row) => ({ kind: 'assignees', assignees: toggledAssignees(assigneesOf(row), assignee) })),
    [edit],
  );
  return { response: data, error: error as unknown, isLoading, retry, toggleComplete, update, toggleAssignee };
};
