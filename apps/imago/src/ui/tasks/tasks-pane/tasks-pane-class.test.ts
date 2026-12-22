import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import {
  taskListLinkClass,
  taskRowLinkClass,
  taskListCountClass,
  taskListEmptyClass,
  taskListRowClass,
  taskListRowTitleClass,
  tasksPaneMessageClass,
  taskViewCountClass,
  taskGlanceItemClass,
  taskGlanceLinkClass,
} from './tasks-pane-class';

const row = 'flex w-full cursor-pointer text-left text-sm no-underline transition-colors duration-120 ease-standard hover:no-underline items-center gap-1 rounded-lg px-2 py-2';

describe('tasks pane classes', () => {
  test('a list row', () => {
    assert({
      given: 'a list row at rest and the open one',
      should: 'be the quiet sidebar row holding its link and ⋯, the open one on the soft accent at full ink',
      actual: [taskListRowClass(false), taskListRowClass(true)],
      expected: [`${row} text-ink-muted hover:bg-surface-overlay hover:text-ink phone:text-ink`, `${row} bg-accent-soft text-ink`],
    });
  });

  test('the row links beside the ⋯ (IMX-6.3)', () => {
    assert({
      given: 'a list row link and a one-line row link',
      should: 'fill the row in the row ink, the list stacked over its bar',
      actual: [taskListLinkClass, taskRowLinkClass],
      expected: [
        'flex min-w-0 flex-1 flex-col gap-1 text-inherit no-underline hover:no-underline',
        'flex min-w-0 flex-1 items-center gap-2 self-stretch text-inherit no-underline hover:no-underline',
      ],
    });
  });

  test('its parts', () => {
    assert({
      given: 'the row’s title, its count, an empty list’s note and the pane’s messages',
      should: 'truncate the title and keep the rest quiet',
      actual: [taskListRowTitleClass, taskListCountClass, taskListEmptyClass, tasksPaneMessageClass],
      expected: [
        'min-w-0 flex-1 truncate',
        'flex-none font-mono text-2xs tabular-nums text-ink-faint',
        'flex-none text-2xs text-ink-faint',
        'px-2 text-sm text-ink-muted',
      ],
    });
  });

  test('a view count', () => {
    assert({
      given: 'an overdue count that is not zero and a quiet count',
      should: 'read the overdue count as a warning and keep the other quiet',
      actual: [taskViewCountClass(true), taskViewCountClass(false)],
      expected: [
        'flex-none font-mono text-2xs tabular-nums font-medium text-status-danger',
        'flex-none font-mono text-2xs tabular-nums text-ink-faint',
      ],
    });
  });
});

describe('editable Needs attention rows (IMX-6.13)', () => {
  test('exact strings', () => {
    assert({
      given: 'a glance row whose fields are set in place, and its title link',
      should: 'tint the row as one and let the title fill it, ahead of the fields',
      actual: [taskGlanceItemClass, taskGlanceLinkClass],
      expected: [
        'group/row flex min-w-0 items-center gap-1 rounded-lg pr-1 text-ink-muted transition-colors duration-120 ease-standard hover:bg-surface-overlay hover:text-ink phone:text-ink',
        'flex w-full cursor-pointer text-left text-sm no-underline transition-colors duration-120 ease-standard hover:no-underline h-8 min-w-0 flex-1 items-center px-2 text-inherit phone:h-phone-row',
      ],
    });
  });
});

