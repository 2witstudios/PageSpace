import { describe, it } from 'vitest';
import { assert } from './riteway.js';
import { decideBrowserSlot, isSlotAbandoned, type BrowserSlotObservation } from '../decide-browser-slot.js';

const RECLAIM = 12 * 60_000;
const decide = (slots: readonly BrowserSlotObservation[], sessionId = 'mine') => decideBrowserSlot({ sessionId, slots, reclaimAfterIdleMs: RECLAIM });
const held = (
  sessionId: string,
  { quietMs = 0, idleMs = 0 as number | null, ended = false, state = 'own' as 'own' | 'drain' } = {},
): BrowserSlotObservation => ({ kind: 'held', lease: { state, sessionId }, quietMs, worker: idleMs === null ? null : { idleMs }, ended });

describe('decideBrowserSlot', () => {
  it('reuses the slot already serving this session, wherever it is', () => {
    assert({
      given: 'this session serving on slot 1, with a free slot before it',
      should: 'reuse slot 1, never start a second browser for the session',
      actual: decide([{ kind: 'free' }, held('mine', { quietMs: RECLAIM * 2 }), { kind: 'absent' }]),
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

  it('never takes a slot from a session that may be live, or one it cannot read', () => {
    assert({
      given: 'a session quiet just under the reclaim time; one whose worker does not answer (installing, or a slow wake) but was active recently; one draining; and an unreadable slot',
      should: 'be busy',
      actual: decide([held('a', { quietMs: RECLAIM - 1 }), held('b', { idleMs: null, quietMs: 5_000 }), held('c', { state: 'drain', idleMs: null, quietMs: 1_000 }), { kind: 'unknown' }]),
      expected: { action: 'busy' },
    });
  });

  it('judges a long-running session by its last activity, not by when it claimed the slot', () => {
    assert({
      given: 'a session instructed a minute ago whose worker missed a health check, and a restarted worker reporting itself fresh for a session quiet past the reclaim time',
      should: 'keep the active one and reclaim the abandoned one',
      actual: [decide([held('active', { idleMs: null, quietMs: 60_000 })]), decide([held('abandoned', { idleMs: 0, quietMs: RECLAIM })])],
      expected: [{ action: 'busy' }, { action: 'claim', slot: 0, create: false }],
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
      given: 'a worker that ended itself; a session quiet exactly the reclaim time, answering and silent; a drain stuck that long; a free and an unreadable slot',
      should: 'call the first four abandoned, and neither slot with nothing to reclaim',
      actual: [
        isSlotAbandoned(held('x', { ended: true }), RECLAIM),
        isSlotAbandoned(held('x', { quietMs: RECLAIM }), RECLAIM),
        isSlotAbandoned(held('x', { idleMs: null, quietMs: RECLAIM }), RECLAIM),
        isSlotAbandoned(held('x', { state: 'drain', idleMs: null, quietMs: RECLAIM }), RECLAIM),
        isSlotAbandoned({ kind: 'free' }, RECLAIM),
        isSlotAbandoned({ kind: 'unknown' }, RECLAIM),
      ],
      expected: [true, true, true, true, false, false],
    });
  });
});
