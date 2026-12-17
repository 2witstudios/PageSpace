import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { tabCloseClass } from './tab-bar-class';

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
