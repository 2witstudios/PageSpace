import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { dueClass, fieldButtonClass, fieldIconClass, glanceDueClass, rowClass } from './tasks-ground-class';
import { quietFieldClass } from '../task-row/task-row-class';

describe('ground row field classes (IMX-6.13)', () => {
  test('exact strings', () => {
    assert({
      given: 'a row, its settable fields, an unset field, its icon and the due dates at both sizes',
      should: 'group the row for its quiet fields, press each field like a ghost control, and reveal unset ones on hover, focus and touch',
      actual: [
        rowClass(false),
        fieldButtonClass,
        quietFieldClass,
        fieldIconClass,
        dueClass('overdue'),
        glanceDueClass('soon'),
        glanceDueClass(null),
      ],
      expected: [
        'group/row flex min-h-10 items-center gap-3 px-2 transition-colors duration-120 ease-standard hover:bg-surface-overlay',
        'flex flex-none cursor-pointer items-center justify-end gap-1 rounded-md border-0 bg-transparent p-1 hover:bg-surface-sunken aria-expanded:bg-surface-sunken',
        'opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 aria-expanded:opacity-100 touch:opacity-100',
        'text-ink-faint',
        'w-16 flex-none text-right text-sm font-medium text-status-danger',
        'flex-none text-xs font-medium text-status-warning-ink',
        'flex-none text-xs text-ink-muted',
      ],
    });
  });
});
