// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { taskItem } from '../task-model/fixtures';
import type { DriveTaskResponse } from '../task-model/task';
import { groundRow, type GroundRow } from './ground-rows';
import { GroundRowFields, type GroundRowEdits } from './ground-row-fields';
import { renderTasksGround } from './tasks-ground.render';
import { renderTaskGlance } from '../tasks-pane/tasks-pane.render';
import { dueDateFor } from '../task-detail/due-date';

vi.mock('../use-tasks/use-tasks', () => ({
  useAssignable: () => ({ assignable: [{ type: 'agent', id: 'agent-1', name: 'Scout' }] }),
}));

HTMLElement.prototype.scrollIntoView ??= () => {};

afterEach(cleanup);

const TODAY = '2026-12-21';

const task = (id: string, extra: Partial<DriveTaskResponse> = {}): DriveTaskResponse => ({
  ...taskItem(id, { title: `Task ${id}` }),
  driveId: 'd1',
  taskListPageId: 'l1',
  taskListPageTitle: 'Launch',
  statusGroup: 'todo',
  statusLabel: 'To Do',
  statusColor: '',
  ...extra,
});

const recorder = () => {
  const calls: unknown[][] = [];
  const edits: GroundRowEdits = {
    today: TODAY,
    setPriority: (row, priority) => calls.push(['priority', row.id, priority]),
    setDue: (row, dueDate) => calls.push(['due', row.id, dueDate]),
    toggleAssignee: (row, person) => calls.push(['assign', row.id, person.id]),
  };
  return { calls, edits };
};

/** Opens a Radix trigger the way a keyboard does (jsdom has no PointerEvent). */
const open = (trigger: HTMLElement) => {
  act(() => {
    fireEvent.keyDown(trigger, { key: 'Enter' });
  });
  act(() => {
    fireEvent.click(trigger);
  });
};

const fields = (row: GroundRow, edits: GroundRowEdits, compact = false) =>
  render(
    <div className="group/row">
      <GroundRowFields row={row} edits={edits} compact={compact} />
    </div>,
  );

describe('GroundRowFields (IMX-6.13)', () => {
  test('each field is a control named for what it sets', () => {
    const { edits } = recorder();
    fields(groundRow(task('a', { priority: 'high', dueDate: '2026-12-24T12:00:00' }), TODAY), edits);
    assert({
      given: 'a high-priority row, due on the 24th, with no one on it',
      should: 'offer Priority, Assign and Due date as buttons, the unset one quiet until the row is reached for',
      actual: [
        screen.getByRole('button', { name: 'Priority: High' }).tagName,
        screen.getByRole('button', { name: 'Assign Task a' }).className.includes('opacity-0'),
        screen.getByRole('button', { name: /^Due date: / }).className.includes('opacity-0'),
      ],
      expected: ['BUTTON', true, false],
    });
  });

  test('priority', () => {
    const { calls, edits } = recorder();
    fields(groundRow(task('a'), TODAY), edits);
    open(screen.getByRole('button', { name: 'Priority: Medium' }));
    act(() => {
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'High' }));
    });
    assert({
      given: 'a medium-priority row set to High from its menu',
      should: 'set that row’s priority',
      actual: calls,
      expected: [['priority', 'a', 'high']],
    });
  });

  test('people', () => {
    const { calls, edits } = recorder();
    fields(groundRow(task('a'), TODAY), edits);
    open(screen.getByRole('button', { name: 'Assign Task a' }));
    act(() => {
      fireEvent.click(screen.getByRole('checkbox', { name: /Assign Scout/ }));
    });
    assert({
      given: 'an unassigned row and the drive’s agent ticked in its picker',
      should: 'put the agent on that row’s task',
      actual: calls,
      expected: [['assign', 'a', 'agent-1']],
    });
  });

  test('due date', () => {
    const { calls, edits } = recorder();
    fields(groundRow(task('a'), TODAY), edits);
    open(screen.getByRole('button', { name: 'Set due date' }));
    const dialog = screen.getByRole('dialog', { name: 'Due date for Task a' });
    act(() => {
      fireEvent.click(within(dialog).getByRole('button', { name: /^Today/ }));
    });
    assert({
      given: 'an undated row given today from its date picker',
      should: 'set its due date to today’s local midnight',
      actual: calls,
      expected: [['due', 'a', dueDateFor(TODAY)]],
    });
  });
});

describe('where the fields show', () => {
  test('a ground row, and a Needs attention row', () => {
    const { edits } = recorder();
    const row = groundRow(task('a', { dueDate: '2026-12-20T12:00:00' }), TODAY);
    render(
      <>
        {renderTasksGround({
          heading: 'Assigned to you',
          subtitle: undefined,
          status: 'active',
          onStatus: () => undefined,
          toggleComplete: () => undefined,
          notice: null,
          edits,
          state: { kind: 'ready', sections: [{ name: 'Overdue', rows: [row] }] },
        })}
        {renderTaskGlance({ rows: [row], more: 0, moreHref: '/d1/tasks/view/assigned', edits, notice: { at: 'a', message: 'Refused' } })}
      </>,
    );
    const ground = screen.getByRole('region', { name: 'Overdue' });
    const glance = screen.getByRole('region', { name: 'Needs attention' });
    const named = (scope: HTMLElement) =>
      ['Priority: Medium', 'Assign Task a', 'Due date: Yesterday'].map((name) => within(scope).queryByRole('button', { name }) !== null);
    assert({
      given: 'the same overdue row on the Overdue ground and in Needs attention, with a refused edit',
      should: 'offer its priority, people and due date in both, keep the glance title a link, and say the refusal under it',
      actual: [named(ground), named(glance), within(glance).getByRole('link').textContent, within(glance).getByRole('status').textContent],
      expected: [[true, true, true], [true, true, true], 'Task a', 'Refused'],
    });
  });
});
