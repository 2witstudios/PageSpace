import { describe, it } from 'vitest';
import { assert } from './riteway.js';
import { decideBrowserSlot, isSlotAbandoned, type BrowserSlotObservation } from '../decide-browser-slot.js';

const RECLAIM = 12 * 60_000;
const decide = (slots: readonly BrowserSlotObservation[], sessionId = 'mine') => decideBrowserSlot({ sessionId, slots, reclaimAfterIdleMs: RECLAIM });
const held = (
  sessionId: string,
  { heldMs = 0, idleMs = 0 as number | null, ended = false, state = 'own' as 'own' | 'drain' } = {},
): BrowserSlotObservation => ({ kind: 'held', lease: { state, sessionId, heldMs }, worker: idleMs === null ? null : { idleMs }, ended });

describe('decideBrowserSlot', () => {
  it('reuses the slot already serving this session, wherever it is', () => {
    assert({
      given: 'this session serving on slot 1, with a free slot before it',
      should: 'reuse slot 1, never start a second browser for the session',
      actual: decide([{ kind: 'free' }, held('mine', { idleMs: RECLAIM * 2 }), { kind: 'absent' }]),
      expected: { action: 'reuse', slot: 1 },
    });
  });

  it('restarts this session on its own slot when its worker is gone', () => {
    assert({
      given: 'this session holding slot 1 with no worker answering, and a free slot 0',
      should: 'claim its own slot 1 rather than spread to another',
      actual: decide([{ kind: 'free' }, held('mine', { idleMs: null })]),
      expected: { action: 'claim', slot: 1, create: false },
    });
  });

  it('prefers a free kept Sprite over creating one', () => {
    assert({
      given: 'slot 0 absent and slot 1 kept and free',
      should: 'claim slot 1 without creating a Sprite',
      actual: decide([{ kind: 'absent' }, { kind: 'free' }]),
      expected: { action: 'claim', slot: 1, create: false },
    });
  });

  it('never takes a slot from a session that may be live', () => {
    assert({
      given: 'other sessions: one recently instructed, one silent (installing, starting, or a slow wake) for under the reclaim time, one draining',
      should: 'be busy',
      actual: decide([held('a', { idleMs: RECLAIM - 1 }), held('b', { idleMs: null, heldMs: RECLAIM - 1 }), held('c', { state: 'drain', idleMs: null, heldMs: 1_000 })]),
      expected: { action: 'busy' },
    });
  });

  it('creates a Sprite in the first empty slot when every kept one is in use', () => {
    assert({
      given: 'slot 0 held by a live session and slots 1 and 2 absent',
      should: 'create slot 1',
      actual: decide([held('other'), { kind: 'absent' }, { kind: 'absent' }]),
      expected: { action: 'claim', slot: 1, create: true },
    });
  });
});

describe('isSlotAbandoned', () => {
  it('calls a session over once it ended itself, went uninstructed, or stayed silent for the reclaim time', () => {
    assert({
      given: 'a worker that ended itself; one idle exactly the reclaim time; one silent that long; a drain stuck that long; and a free slot',
      should: 'call the first four abandoned and the free slot not (nothing to reclaim)',
      actual: [
        isSlotAbandoned(held('x', { ended: true }), RECLAIM),
        isSlotAbandoned(held('x', { idleMs: RECLAIM }), RECLAIM),
        isSlotAbandoned(held('x', { idleMs: null, heldMs: RECLAIM }), RECLAIM),
        isSlotAbandoned(held('x', { state: 'drain', idleMs: null, heldMs: RECLAIM }), RECLAIM),
        isSlotAbandoned({ kind: 'free' }, RECLAIM),
      ],
      expected: [true, true, true, true, false],
    });
  });
});
