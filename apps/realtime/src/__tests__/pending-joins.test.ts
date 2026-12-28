import { describe, it, expect } from 'vitest';
import { createPendingJoins } from '../pending-joins';

describe('createPendingJoins', () => {
  it('given a leave while the join is pending, should cancel that join', () => {
    const joins = createPendingJoins();
    const join = joins.start('room');
    joins.cancel('room');
    expect(join.cancelled).toBe(true);
  });

  it('given a leave then a second join, should cancel only the first', () => {
    const joins = createPendingJoins();
    const first = joins.start('room');
    joins.cancel('room');
    const second = joins.start('room');
    joins.finish(first);
    expect([first.cancelled, second.cancelled]).toEqual([true, false]);
    joins.cancel('room');
    expect(second.cancelled).toBe(true);
  });

  it('given two joins of one room and a leave, should cancel both', () => {
    const joins = createPendingJoins();
    const pending = [joins.start('room'), joins.start('room')];
    joins.cancel('room');
    expect(pending.map((join) => join.cancelled)).toEqual([true, true]);
  });

  it('given a leave of another room, should leave the join alone', () => {
    const joins = createPendingJoins();
    const join = joins.start('room');
    joins.cancel('other');
    expect(join.cancelled).toBe(false);
  });

  it('given the socket closed, should cancel what is pending and anything started after', () => {
    const joins = createPendingJoins();
    const before = joins.start('room');
    joins.close();
    expect([before.cancelled, joins.start('room').cancelled]).toEqual([true, true]);
  });
});
