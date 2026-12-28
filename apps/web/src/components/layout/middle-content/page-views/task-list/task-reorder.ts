import type { TaskItem } from './task-list-types';

/**
 * Pure core of the drag reorder: paint the move, and undo it if the server refuses.
 *
 * The undo moves one task back inside the CURRENT cache instead of restoring a copy of the
 * list, so a task added, edited or moved since the drag is kept.
 */

type TaskPage = { tasks: TaskItem[] };

const positionOf = (task: TaskItem): number => task.page?.position ?? task.position;

const withPosition = (task: TaskItem, position: number): TaskItem => ({
  ...task,
  position,
  ...(task.page ? { page: { ...task.page, position } } : {}),
});

/** Where a task sat before a move, and where every other task was at that moment. */
export interface TaskOrigin {
  position: number;
  /** Tasks above it. */
  above: ReadonlyMap<string, number>;
  /** Tasks below it. */
  below: ReadonlyMap<string, number>;
}

export interface TaskMove {
  taskId: string;
  /** The position the move gives the task, in the cache and on the server. */
  toPosition: number;
}

// Splits a reordered task list back into the same number of pages, each keeping its
// original size (and every other field, e.g. hasMore, untouched), so
// getHasMoreTasks/isLoadingNextTaskPage stay correct through the optimistic window
// instead of collapsing every loaded page into one.
export const redistributeTasksAcrossPages = <P extends TaskPage>(
  pages: P[],
  reorderedTasks: TaskItem[],
): P[] => {
  let cursor = 0;
  return pages.map((p) => {
    const chunk = reorderedTasks.slice(cursor, cursor + p.tasks.length);
    cursor += p.tasks.length;
    return { ...p, tasks: chunk };
  });
};

export const findTaskOrigin = (
  pages: readonly TaskPage[] | undefined,
  taskId: string,
): TaskOrigin | null => {
  const tasks = pages?.flatMap((p) => p.tasks) ?? [];
  const index = tasks.findIndex((t) => t.id === taskId);
  if (index === -1) return null;
  const positions = (some: TaskItem[]) => new Map(some.map((t) => [t.id, positionOf(t)]));
  return {
    position: positionOf(tasks[index]),
    above: positions(tasks.slice(0, index)),
    below: positions(tasks.slice(index + 1)),
  };
};

/**
 * Put the task beside the one it was dropped on. Works on the whole cache, not the rows on
 * screen: tasks hidden by a client-side filter keep their place. The new position is stored
 * too, because the next drag computes its own position from its neighbours'.
 */
export const applyTaskMove = <P extends TaskPage>(
  pages: P[] | undefined,
  { taskId, toPosition, overId, placeAfter }: TaskMove & { overId: string; placeAfter: boolean },
): P[] | undefined => {
  if (!pages) return pages;
  const tasks = pages.flatMap((p) => p.tasks);
  const moved = tasks.find((t) => t.id === taskId);
  const rest = tasks.filter((t) => t.id !== taskId);
  const overIndex = rest.findIndex((t) => t.id === overId);
  if (!moved || overIndex === -1) return pages;
  rest.splice(overIndex + (placeAfter ? 1 : 0), 0, withPosition(moved, toPosition));
  return redistributeTasksAcrossPages(pages, rest);
};

/**
 * Undo a move the server refused. Leaves the list alone when the task is gone or no longer
 * holds the position this move gave it: a refetch or a later drag has taken it over.
 */
export const revertTaskMove = <P extends TaskPage>(
  pages: P[] | undefined,
  { taskId, toPosition }: TaskMove,
  origin: TaskOrigin,
): P[] | undefined => {
  if (!pages) return pages;
  const tasks = pages.flatMap((p) => p.tasks);
  const moved = tasks.find((t) => t.id === taskId);
  if (!moved || positionOf(moved) !== toPosition) return pages;

  const rest = tasks.filter((t) => t.id !== taskId);
  // Return to just below the nearest task that was above it and has not itself moved since.
  let index = rest.findLastIndex((t) => origin.above.get(t.id) === positionOf(t)) + 1;
  // A task that arrived or moved into that gap since goes first if it sorts first. The tasks
  // that were below and have not moved are never passed, whatever their positions say.
  while (
    index < rest.length &&
    origin.below.get(rest[index].id) !== positionOf(rest[index]) &&
    positionOf(rest[index]) < origin.position
  ) index += 1;
  rest.splice(index, 0, withPosition(moved, origin.position));
  return redistributeTasksAcrossPages(pages, rest);
};
