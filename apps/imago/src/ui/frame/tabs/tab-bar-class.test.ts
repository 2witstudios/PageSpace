import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { tabCloseClass } from './tab-bar-class';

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
