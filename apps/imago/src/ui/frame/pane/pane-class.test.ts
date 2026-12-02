import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { paneClass, paneControlClass, paneHeaderClass } from './pane-class';

describe('paneClass()', () => {
  test('the same moving edges apply to normal and raised panes', () => {
    assert({
      given: 'an inline pane and an overlay',
      should: 'position and animate both while raising the overlay above the scrim',
      actual: [paneClass(false), paneClass(true)],
      expected: [
        'workspace-motion absolute inset-y-0 flex min-w-0 overflow-clip',
        'workspace-motion absolute inset-y-0 flex min-w-0 overflow-clip z-popover bg-background shadow-sheet',
      ],
    });
  });
});

describe('paneHeaderClass', () => {
  test('the shared header', () => {
    assert({
      given: 'any pane header',
      should: 'be the 48px row with a hairline under it',
      actual: paneHeaderClass,
      expected: 'flex h-pane-header flex-none items-center gap-1 border-b border-hairline pr-2 pl-4 text-sm phone:h-phone-head phone:border-b-0 phone:pr-1 phone:pl-4 phone:text-base',
    });
  });
});

describe('paneControlClass', () => {
  test('a borderless icon control', () => {
    assert({
      given: 'a head control such as close',
      should: 'be a borderless 28px ghost square that tints on hover',
      actual: paneControlClass,
      expected:
        'flex size-head-control flex-none cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-ink-muted no-underline hover:bg-fill hover:text-ink hover:no-underline phone:size-spine-tile-small phone:rounded-lg phone:text-ink',
    });
  });
});
