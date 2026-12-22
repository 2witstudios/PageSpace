import type { ActionResult } from '../use-tasks/use-tasks';
import type { TaskPatch } from '../task-edit/task-edit';
import type { Assignee } from '../task-model/task';
import type { GroundRowEdits } from './ground-row-fields';

/** The writes a row's fields need, as useDriveTasks gives them. */
export type GroundWrites = {
  readonly update: (taskId: string, patch: TaskPatch) => Promise<ActionResult>;
  readonly toggleAssignee: (taskId: string, assignee: Assignee) => Promise<ActionResult>;
};

/** A refusal said under the row it was made on; null clears it. */
export type SayNotice = (notice: { readonly at: string; readonly message: string } | null) => void;

/**
 * A row's field edits bound to the drive's writes: each clears the last refusal, saves, and
 * says why under the row if the server refused.
 */
export const groundEdits = (today: string, writes: GroundWrites, say: SayNotice): GroundRowEdits => {
  const run = (taskId: string, write: () => Promise<ActionResult>) => {
    say(null);
    void write().then((result) => say(result.ok ? null : { at: taskId, message: result.refusal }));
  };
  return {
    today,
    setPriority: (row, priority) => run(row.id, () => writes.update(row.id, { priority })),
    setDue: (row, dueDate) => run(row.id, () => writes.update(row.id, { dueDate })),
    toggleAssignee: (row, person) => run(row.id, () => writes.toggleAssignee(row.id, person)),
  };
};
