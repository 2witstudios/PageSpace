import { describe, it, expect } from 'vitest';
import { applyTaskMove, findTaskOrigin, revertTaskMove, type TaskOrigin } from '../task-reorder';
import type { TaskItem } from '../task-list-types';

const task = (id: string, position: number): TaskItem =>
  ({ id, title: id, position, page: { id: `p-${id}`, type: 'TASK_LIST', isTrashed: false, position } }) as unknown as TaskItem;
const ids = (pages: { tasks: TaskItem[] }[] | undefined) => pages?.map((p) => p.tasks.map((t) => t.id).join(''));
const originOf = (pages: { tasks: TaskItem[] }[], id: string): TaskOrigin => {
  const origin = findTaskOrigin(pages, id);
  if (!origin) throw new Error(`no ${id}`);
  return origin;
};

const before = [{ tasks: [task('a', 1), task('b', 2)] }, { tasks: [task('c', 3), task('d', 4)] }];
const dToTop = { taskId: 'd', toPosition: 0, overId: 'a', placeAfter: false };

describe('applyTaskMove', () => {
  it('places the task beside its target, keeps page sizes, and stores the new position', () => {
    const after = applyTaskMove(before, dToTop);
    expect(ids(after)).toEqual(['da', 'bc']);
    expect(after?.[0].tasks[0].page?.position).toBe(0);
    expect(ids(applyTaskMove(before, { taskId: 'a', toPosition: 3.5, overId: 'c', placeAfter: true }))).toEqual(['bc', 'ad']);
  });

  it('leaves the list alone when either task is not in it', () => {
    expect(applyTaskMove(before, { ...dToTop, overId: 'x' })).toBe(before);
    expect(applyTaskMove(before, { ...dToTop, taskId: 'x' })).toBe(before);
    expect(applyTaskMove(undefined, dToTop)).toBeUndefined();
  });
});

describe('revertTaskMove', () => {
  const origin = originOf(before, 'd');
  const moved = applyTaskMove(before, dToTop)!;

  it('restores the exact list when nothing else changed', () => {
    expect(revertTaskMove(moved, dToTop, origin)).toEqual(before);
  });

  it('restores the order of tasks that share a position', () => {
    const tied = [{ tasks: [task('a', 0), task('b', 0), task('c', 0)] }];
    const move = { taskId: 'b', toPosition: -1, overId: 'a', placeAfter: false };
    expect(revertTaskMove(applyTaskMove(tied, move), move, originOf(tied, 'b'))).toEqual(tied);
  });

  it('keeps a task that was added since', () => {
    const withNew = [moved[0], { tasks: [...moved[1].tasks, task('n', 5)] }];
    expect(ids(revertTaskMove(withNew, dToTop, origin))).toEqual(['ab', 'cdn']);
  });

  it('keeps an edit made to the moved task since', () => {
    const edited = moved.map((p) => ({ tasks: p.tasks.map((t) => (t.id === 'd' ? { ...t, title: 'renamed' } : t)) }));
    expect(revertTaskMove(edited, dToTop, origin)?.[1].tasks[1].title).toBe('renamed');
  });

  it('keeps a later move of another task, including one that was its neighbour', () => {
    const cToTop = applyTaskMove(moved, { taskId: 'c', toPosition: -1, overId: 'd', placeAfter: false });
    expect(ids(revertTaskMove(cToTop, dToTop, origin))).toEqual(['ca', 'bd']);
  });

  it('puts the first task back below one that was moved above it since', () => {
    const aDown = { taskId: 'a', toPosition: 3.5, overId: 'c', placeAfter: true };
    const later = applyTaskMove(applyTaskMove(before, aDown), { taskId: 'd', toPosition: 0, overId: 'b', placeAfter: false });
    expect(ids(revertTaskMove(later, aDown, originOf(before, 'a')))).toEqual(['da', 'bc']);
  });

  it('does nothing once the task was moved again, reloaded or deleted', () => {
    const again = applyTaskMove(moved, { taskId: 'd', toPosition: 1.5, overId: 'a', placeAfter: true });
    expect(revertTaskMove(again, dToTop, origin)).toBe(again);
    expect(revertTaskMove(before, dToTop, origin)).toBe(before);
    const deleted = [{ tasks: [task('a', 1)] }];
    expect(revertTaskMove(deleted, dToTop, origin)).toBe(deleted);
  });
});
