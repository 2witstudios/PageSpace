import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { listBodyClass, listBodyClassFor, listPaneClass } from './list-pane-class';

describe('listPaneClass()', () => {
  test('the variants', () => {
    assert({
      given: 'the wide list, the narrow tree and the phone drawer',
      should: 'fill the allocated pane width and allow content to shrink; in the drawer, take the rest of it on the page ground with no rule',
      actual: [listPaneClass('list'), listPaneClass('tree'), listPaneClass('drawer')],
      expected: [
        'flex h-full w-full min-w-0 flex-1 flex-col bg-shell-well phone:bg-tint',
        'flex h-full w-full min-w-0 flex-1 flex-col bg-shell-well phone:bg-tint',
        'flex min-h-0 w-full min-w-0 flex-1 flex-col bg-background',
      ],
    });
  });

  test('the body', () => {
    assert({
      given: 'the list body',
      should: 'scroll on its own under the header, padded 8px, its end clear of the home indicator on a phone',
      actual: listBodyClass,
      expected: 'flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-2 py-2 scrollbar-thin phone:phone-safe-bottom',
    });
  });

  test('the body in the phone drawer', () => {
    const has = (variant: 'list' | 'drawer', cls: string) => listBodyClassFor(variant).split(' ').includes(cls);
    assert({
      given: 'a column body and a drawer body',
      should: 'scroll the column clear of the home indicator, and leave both to the drawer, which scrolls its lists as one',
      actual: (['list', 'drawer'] as const).map((variant) => ['overflow-y-auto', 'phone:phone-safe-bottom'].map((cls) => has(variant, cls))),
      expected: [[true, true], [false, false]],
    });
  });
});
