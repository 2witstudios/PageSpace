import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { taskItem } from '../task-model/fixtures';
import { assigneesOf } from '../task-model/from-api';
import type { Assignee, DriveTaskResponse, DriveTasksResponse } from '../task-model/task';
import { editedTasks } from './drive-task-edit';

const row = (id: string, extra: Partial<DriveTaskResponse> = {}): DriveTaskResponse => ({
  ...taskItem(id),
  driveId: 'd1',
  taskListPageId: 'l1',
  taskListPageTitle: 'Launch',
  statusGroup: 'todo',
  statusLabel: 'To Do',
  statusColor: '',
  ...extra,
});

const response = (tasks: readonly DriveTaskResponse[]): DriveTasksResponse => ({
  tasks,
  pagination: { total: tasks.length, limit: 50, offset: 0, hasMore: false },
});

const ada: Assignee = { type: 'user', id: 'u1', name: 'Ada', image: '/a.png' };
const scout: Assignee = { type: 'agent', id: 'agent-1', name: 'Scout' };

describe('editedTasks()', () => {
  test('a field edit', () => {
    const before = response([row('a'), row('b')]);
    const after = editedTasks(before, 'b', { kind: 'patch', patch: { priority: 'high', dueDate: '2026-12-24T00:00:00.000Z' } });
    assert({
      given: 'a priority and a due date set on the second of two rows',
      should: 'change only that row, and only those fields',
      actual: [after.tasks[0], after.tasks[1]?.priority, after.tasks[1]?.dueDate, after.tasks[1]?.title, after.pagination],
      expected: [before.tasks[0], 'high', '2026-12-24T00:00:00.000Z', 'Task b', before.pagination],
    });
  });

  test('a cleared due date', () => {
    const after = editedTasks(response([row('a', { dueDate: '2026-12-24T00:00:00.000Z' })]), 'a', { kind: 'patch', patch: { dueDate: null } });
    assert({
      given: 'a due date cleared',
      should: 'leave the row with none',
      actual: after.tasks[0]?.dueDate,
      expected: null,
    });
  });

  test('who is on the task', () => {
    const after = editedTasks(response([row('a', { assigneeId: 'old', assignee: { id: 'old', name: 'Old', image: null } })]), 'a', {
      kind: 'assignees',
      assignees: [ada, scout],
    });
    const cleared = editedTasks(after, 'a', { kind: 'assignees', assignees: [] });
    assert({
      given: 'a person and an agent put on a task, then everyone taken off',
      should: 'read back as exactly those people, then as no one, legacy fields included',
      actual: [
        assigneesOf(after.tasks[0] ?? row('x')).map(({ type, id, name }) => [type, id, name]),
        [after.tasks[0]?.assigneeId, after.tasks[0]?.assigneeAgentId],
        assigneesOf(cleared.tasks[0] ?? row('x')),
      ],
      expected: [[['user', 'u1', 'Ada'], ['agent', 'agent-1', 'Scout']], ['u1', 'agent-1'], []],
    });
  });
});
