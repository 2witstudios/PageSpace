// An edit to one row of GET /api/tasks, applied to the answer the way the
// server will apply it, so useDriveTasks can show it at once (on a ground or
// the Needs attention glance) while the request is in flight.

import type { TaskPatch } from '../task-edit/task-edit';
import type { Assignee, DriveTasksResponse, TaskAssigneeResponse } from '../task-model/task';

export type DriveTaskEdit =
  | { readonly kind: 'patch'; readonly patch: TaskPatch }
  | { readonly kind: 'assignees'; readonly assignees: readonly Assignee[] };

/** Who is on a task as task_assignees rows: what assigneesOf reads back. */
const assigneeRows = (taskId: string, people: readonly Assignee[]): readonly TaskAssigneeResponse[] =>
  people.map((person) =>
    person.type === 'user'
      ? {
          id: `pending-${person.id}`,
          taskId,
          userId: person.id,
          agentPageId: null,
          user: { id: person.id, name: person.name, image: person.image ?? null, accountType: person.accountType ?? null },
        }
      : {
          id: `pending-${person.id}`,
          taskId,
          userId: null,
          agentPageId: person.id,
          agentPage: { id: person.id, title: person.name, type: 'AI_CHAT' },
        },
  );

/** The answer with one task edited; every other row, and the paging, as they were. */
export const editedTasks = (response: DriveTasksResponse, taskId: string, edit: DriveTaskEdit): DriveTasksResponse => ({
  ...response,
  tasks: response.tasks.map((task) => {
    if (task.id !== taskId) return task;
    if (edit.kind === 'patch') return { ...task, ...edit.patch };
    const firstUser = edit.assignees.find((person) => person.type === 'user');
    const firstAgent = edit.assignees.find((person) => person.type === 'agent');
    // The legacy single-assignee fields follow the first person and agent, as the server keeps them.
    return {
      ...task,
      assignees: assigneeRows(task.id, edit.assignees),
      assigneeId: firstUser?.id ?? null,
      assigneeAgentId: firstAgent?.id ?? null,
      assignee: null,
      assigneeAgent: null,
    };
  }),
});
