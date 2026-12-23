// @vitest-environment jsdom
import { act, useState, type ComponentType } from 'react';
import { afterEach, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, press, typeInto, unmountAll } from '../../test-support/dom';
import { BoardView } from '../board-view/board-view';
import { list as taskList, task } from '../task-model/fixtures';
import type { ActionResult, TaskActions } from '../use-tasks/use-tasks';
import { TreeView } from './tree-view';

afterEach(unmountAll);

/** Plan launch > Draft copy > Outline: two levels, as a board draws its first level as cards. */
const launch = taskList('l1', [
  task('p', {
    title: 'Plan launch',
    subTaskCount: 1,
    subtasks: taskList('page-p', [
      task('a', { title: 'Draft copy', subTaskCount: 1, subtasks: taskList('page-a', [task('a1', { title: 'Outline' })]) }),
    ]),
  }),
], { title: 'Launch' });

const views: ReadonlyArray<readonly [string, ComponentType<Parameters<typeof TreeView>[0]>]> = [
  ['tree', TreeView],
  ['board', (props) => <BoardView {...props} />],
];

test.each(views)('a subtask added in the %s, when its parent is closed before the save is answered', async (_name, View) => {
  let answer: (result: ActionResult) => void = () => {};
  const create = vi.fn(() => new Promise<ActionResult>((resolve) => { answer = resolve; }));
  const actions = { create } as unknown as TaskActions;
  function Screen() {
    const [open, setOpen] = useState<readonly string[]>(['p', 'a']);
    return (
      <View
        list={launch}
        actions={actions}
        today="2026-10-05"
        editable
        reorderable={false}
        expandedIds={open}
        toggleExpanded={(id) => setOpen((ids) => (ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id]))}
        expand={(id) => setOpen((ids) => (ids.includes(id) ? ids : [...ids, id]))}
      />
    );
  }
  const container = mount(<Screen />);
  const under = () => container.querySelector('ul[aria-label="Draft copy"]');
  const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle Draft copy"]');
  const add = [...(under()?.querySelectorAll('button') ?? [])].find((button) => button.textContent === 'Add subtask');
  if (toggle === null || add === undefined) throw new Error('the open level is missing');
  click(add);
  const field = under()?.querySelector<HTMLInputElement>('input[aria-label="Add subtask"]');
  if (!field) throw new Error('the field is missing');
  typeInto(field, 'Proofread');
  press(field, 'Enter');
  const whileSaving = under() !== null;
  click(toggle);
  await act(async () => answer({ ok: true }));
  assert({
    given: 'a title entered under an open task, the task closed, then the save answered',
    should: 'add it to that task’s list, and leave the task closed',
    actual: { created: create.mock.calls, whileSaving, open: under() !== null },
    expected: { created: [['page-a', { title: 'Proofread' }]], whileSaving: true, open: false },
  });
});
