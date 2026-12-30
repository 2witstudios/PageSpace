import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { tabClass, tabCloseClass, tabListClass } from './tab-bar-class';

describe('a tab’s ×', () => {
  test('exact strings', () => {
    assert({
      given: 'an inactive and the active tab’s ×',
      should: 'show the inactive one on hover, focus and always on touch (IMX-6.12), and the active one always',
      actual: [tabCloseClass(false), tabCloseClass(true)],
      expected: [
        'flex size-tab-close flex-none cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-ink-muted hover:bg-fill focus-visible:opacity-100 opacity-0 group-hover:opacity-100 touch:opacity-100',
        'flex size-tab-close flex-none cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-ink-muted hover:bg-fill focus-visible:opacity-100 opacity-100',
      ],
    });
  });

  test('never a hidden target on touch', () => {
    const tokens = (selected: boolean) => tabCloseClass(selected).split(' ');
    assert({
      given: 'an inactive tab’s × on a touch screen, which has no hover to reveal it',
      should: 'show it, so a tab closes without first being opened, rather than hide or sit invisible',
      actual: [tokens(false).includes('touch:opacity-100'), tokens(false).includes('touch:hidden')],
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
        'flex min-w-0 items-center gap-1 self-stretch overflow-x-auto px-1 scrollbar-none',
        'group relative flex h-head-control items-center gap-1 rounded-lg text-sm touch-callout-none min-w-tab-min shrink basis-tab-max pr-1 pl-3 bg-center-sheet font-semibold text-ink shadow-1',
        'group relative flex h-head-control items-center gap-1 rounded-lg text-sm touch-callout-none min-w-tab-min shrink basis-tab-max pr-1 pl-3 text-ink-muted hover:bg-fill',
        'group relative flex h-head-control items-center gap-1 rounded-lg text-sm touch-callout-none flex-none px-2 text-ink-muted hover:bg-fill',
      ],
    });
  });
});
