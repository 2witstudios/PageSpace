import { describe, it } from 'vitest';
import { assert } from './riteway.js';
import { browserMachineSpriteName, browserSpriteName } from '../browser-sprite-name.js';

describe('browserSpriteName', () => {
  it('derives one short DNS-safe label per session', () => {
    const long = `bws_${'a1'.repeat(40)}`;
    assert({
      given: 'a session id with an underscore prefix, and one far longer than a label allows',
      should: 'give a lowercase bws- name, cut to the 48-character label budget',
      actual: [browserSpriteName('bws_0123ABCdef'), browserSpriteName(long)],
      expected: ['bws-0123abcdef', `bws-${'a1'.repeat(22)}`],
    });
  });
});

describe('browserMachineSpriteName', () => {
  it('gives each slot of an agent machine its own short DNS-safe label', () => {
    const id = `bwm_${'ab'.repeat(20)}`;
    const names = [0, 1, 2].map((slot) => browserMachineSpriteName(id, slot));
    assert({
      given: 'a machine id and three slots',
      should: 'give distinct lowercase bwm- names within the 48-character budget, ending in the slot',
      actual: { names, distinct: new Set(names).size, longest: Math.max(...names.map((name) => name.length)) },
      expected: { names: [`bwm-${'ab'.repeat(20)}-0`, `bwm-${'ab'.repeat(20)}-1`, `bwm-${'ab'.repeat(20)}-2`], distinct: 3, longest: 46 },
    });
  });

  it('keeps the slot suffix whole when the id is too long for the label', () => {
    const name = browserMachineSpriteName(`bwm_${'c'.repeat(80)}`, 12);
    assert({
      given: 'an id longer than the label budget and a two-digit slot',
      should: 'cut the id, never the slot',
      actual: { length: name.length, end: name.slice(-3) },
      expected: { length: 48, end: '-12' },
    });
  });
});
