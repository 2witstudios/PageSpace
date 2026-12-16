import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { DESKTOP_BUDGET, TOUCH_BUDGET, budgetFor, frameDue, paceFor } from './metal-budget';

describe('budgetFor()', () => {
  test('pointers', () => {
    assert({
      given: 'a coarse pointer and a fine one',
      should: 'spend the touch budget on the first and the desktop budget on the second',
      actual: [budgetFor({ coarse: true }), budgetFor({ coarse: false })],
      expected: [TOUCH_BUDGET, DESKTOP_BUDGET],
    });
  });
});

describe('paceFor()', () => {
  const at = (quiet: number, mood: 'idle' | 'listening' | 'thinking' | 'speaking' = 'idle') =>
    paceFor(TOUCH_BUDGET, { now: 100_000, lastInput: 100_000 - quiet, mood });

  test('quiet spells', () => {
    assert({
      given: 'no input for 1s, 3s and 10s in the idle mood on touch',
      should: 'run active, then idle, then stop',
      actual: [at(1000), at(3000), at(10_000)],
      expected: ['active', 'idle', 'stopped'],
    });
  });

  test('a turn under way', () => {
    assert({
      given: 'a long quiet spell while Imago thinks or speaks',
      should: 'stay active',
      actual: [at(60_000, 'thinking'), at(60_000, 'speaking')],
      expected: ['active', 'active'],
    });
  });

  test('listening', () => {
    assert({
      given: 'a focused composer nobody types into',
      should: 'quieten like idle',
      actual: at(10_000, 'listening'),
      expected: 'stopped',
    });
  });
});

describe('frameDue()', () => {
  test('frame caps', () => {
    assert({
      given: 'rAF at 120Hz (8.3ms) and 60Hz (16.7ms) against the desktop cap of 60fps',
      should: 'skip every other 120Hz frame and draw every 60Hz frame',
      actual: [frameDue(DESKTOP_BUDGET, 'active', 8.3, 0), frameDue(DESKTOP_BUDGET, 'active', 16.6, 0), frameDue(DESKTOP_BUDGET, 'active', 15.9, 0)],
      expected: [false, true, true],
    });
  });

  test('idle rate', () => {
    assert({
      given: 'the idle pace on touch (15fps)',
      should: 'wait about 67ms between frames',
      actual: [frameDue(TOUCH_BUDGET, 'idle', 50, 0), frameDue(TOUCH_BUDGET, 'idle', 66, 0)],
      expected: [false, true],
    });
  });
});
