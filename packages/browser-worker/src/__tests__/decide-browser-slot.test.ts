import { describe, it } from 'vitest';
import { assert } from './riteway.js';
import { decideBrowserSlot, type BrowserSlotObservation } from '../decide-browser-slot.js';

const RECLAIM = 12 * 60_000;
const decide = (slots: readonly BrowserSlotObservation[], sessionId = 'mine') => decideBrowserSlot({ sessionId, slots, reclaimAfterIdleMs: RECLAIM });
const serving = (sessionId: string, idleMs = 0): BrowserSlotObservation => ({ kind: 'serving', sessionId, idleMs });

describe('decideBrowserSlot', () => {
  it('reuses the slot already serving this session, wherever it is', () => {
    assert({
      given: 'this session on slot 1, with a free slot before it',
      should: 'reuse slot 1, never start a second browser for the session',
      actual: decide([{ kind: 'idle' }, serving('mine', RECLAIM * 2), { kind: 'absent' }]),
      expected: { action: 'reuse', slot: 1 },
    });
  });

  it('prefers a kept Sprite with no worker over creating one', () => {
    assert({
      given: 'slot 0 absent and slot 1 kept but idle',
      should: 'claim slot 1 without creating a Sprite',
      actual: decide([{ kind: 'absent' }, { kind: 'idle' }]),
      expected: { action: 'claim', slot: 1, create: false },
    });
  });

  it('reclaims a worker its session has abandoned, but never one in use', () => {
    assert({
      given: 'another session idle exactly the reclaim time, and one idle a moment less',
      should: 'claim the abandoned one; with only the recent one and no room, be busy',
      actual: [decide([serving('other', RECLAIM - 1), serving('stale', RECLAIM)]), decide([serving('other', RECLAIM - 1)])],
      expected: [{ action: 'claim', slot: 1, create: false }, { action: 'busy' }],
    });
  });

  it('creates a Sprite in the first empty slot when every kept one is in use', () => {
    assert({
      given: 'slot 0 serving another session and slots 1 and 2 absent',
      should: 'create slot 1',
      actual: decide([serving('other'), { kind: 'absent' }, { kind: 'absent' }]),
      expected: { action: 'claim', slot: 1, create: true },
    });
  });
});
