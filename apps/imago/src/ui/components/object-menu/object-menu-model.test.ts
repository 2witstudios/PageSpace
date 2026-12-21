import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { LONG_PRESS_MS, LONG_PRESS_SLOP_PX, isMenuKey, movedBeyondSlop, objectMenuLabel } from './object-menu-model';

describe('isMenuKey()', () => {
  test('the keys that open a context menu', () => {
    assert({
      given: 'the ContextMenu key, Shift+F10, plain F10 and Shift+Enter',
      should: 'open the menu for the first two only',
      actual: [
        isMenuKey({ key: 'ContextMenu', shiftKey: false }),
        isMenuKey({ key: 'F10', shiftKey: true }),
        isMenuKey({ key: 'F10', shiftKey: false }),
        isMenuKey({ key: 'Enter', shiftKey: true }),
      ],
      expected: [true, true, false, false],
    });
  });
});

describe('movedBeyondSlop()', () => {
  test('a finger that drifts versus one that scrolls', () => {
    assert({
      given: 'a press that moved a few pixels, and one that moved past the slop',
      should: 'keep the long-press for the first and cancel it for the second',
      actual: [
        movedBeyondSlop({ x: 10, y: 10 }, { x: 14, y: 13 }),
        movedBeyondSlop({ x: 10, y: 10 }, { x: 10, y: 10 + LONG_PRESS_SLOP_PX + 1 }),
      ],
      expected: [false, true],
    });
  });

  test('the long-press timing', () => {
    assert({
      given: 'the long-press delay',
      should: "be half a second, the platforms' own long-press",
      actual: LONG_PRESS_MS,
      expected: 500,
    });
  });
});

describe('objectMenuLabel()', () => {
  test('names the ⋯ for its object', () => {
    assert({
      given: 'an object name',
      should: 'name the trigger "Actions for <name>"',
      actual: objectMenuLabel('Q4 Launch Plan'),
      expected: 'Actions for Q4 Launch Plan',
    });
  });
});
