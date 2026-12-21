import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { tabClass, tabCloseClass, tabListClass } from './tab-bar-class';

describe('a tab’s ×', () => {
  test('never a hidden target on touch', () => {
    const tokens = (selected: boolean) => tabCloseClass(selected).split(' ');
    assert({
      given: 'an inactive tab’s × on a touch screen, which has no hover to reveal it',
      should: 'leave the layout rather than sit there invisible but tappable (the active tab keeps its ×)',
      actual: [tokens(false).includes('touch:hidden'), tokens(true).includes('touch:hidden')],
      expected: [true, false],
    });
  });
});

describe('tab classes (IMX-6.6)', () => {
  test('exact strings', () => {
    assert({
      given: 'the tablist, an active, an inactive and a pinned tab',
      should: 'keep the reviewed class lists',
      actual: [tabListClass, tabClass(true), tabClass(false), tabClass(false, true)],
      expected: [
        'flex min-w-0 items-center gap-1',
        'group relative flex h-head-control items-center gap-1 rounded-lg text-sm touch-callout-none min-w-tab-min shrink basis-tab-max pr-1 pl-3 bg-center-sheet font-semibold text-ink shadow-1',
        'group relative flex h-head-control items-center gap-1 rounded-lg text-sm touch-callout-none min-w-tab-min shrink basis-tab-max pr-1 pl-3 text-ink-muted hover:bg-fill',
        'group relative flex h-head-control items-center gap-1 rounded-lg text-sm touch-callout-none flex-none px-2 text-ink-muted hover:bg-fill',
      ],
    });
  });
});
