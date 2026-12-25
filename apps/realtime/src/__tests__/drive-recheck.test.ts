import { describe, expect, it, vi } from 'vitest';

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { realtime: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));
vi.mock('@pagespace/lib/permissions/open-rooms', () => ({ findLostPageRooms: vi.fn() }));

import { createDriveQueue, parseRecheckRequest } from '../drive-recheck';

describe('createDriveQueue', () => {
  /** A queue whose checks end one by one when told to. */
  const held = () => {
    const started: string[] = [];
    const ends: ((error?: Error) => void)[] = [];
    const queue = createDriveQueue((driveId) => {
      started.push(driveId);
      return new Promise<void>((resolve, reject) => ends.push((error) => (error ? reject(error) : resolve())));
    });
    const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
    return { started, end: async (n: number, error?: Error) => { ends[n](error); await settled(); }, queue, settled };
  };

  it('should check one drive at a time, in order, and share a turn that has not begun', async () => {
    const { started, end, queue, settled } = held();
    const first = queue('a');
    await settled();
    // `a` is being checked already: this change may be newer than what that check has read
    const [again, other, shared] = [queue('a'), queue('b'), queue('a')];
    expect(shared).toBe(again);
    await settled();
    expect(started).toEqual(['a']);
    await end(0);
    expect(started).toEqual(['a', 'a']);
    await end(1);
    expect(started).toEqual(['a', 'a', 'b']);
    await end(2);
    await Promise.all([first, again, other]);
  });

  it('should go on after a check that fails, and tell only whoever asked for it', async () => {
    const { started, end, queue, settled } = held();
    const [failing, next] = [queue('a'), queue('b')];
    const failure = expect(failing).rejects.toThrow('down');
    await settled();
    await end(0, new Error('down'));
    await failure;
    expect(started).toEqual(['a', 'b']);
    await end(1);
    await next;
  });
});

describe('parseRecheckRequest', () => {
  it('should name the drive of a well-formed request', () => {
    expect(parseRecheckRequest('{"driveId":"tz4a98xxat96iws9zmbrgj3a"}')).toBe('tz4a98xxat96iws9zmbrgj3a');
  });
  it.each(['', '{', 'null', '3', '{}', '{"driveId":5}', '{"driveId":"drive:x"}'])('should name none for %j', (body) => {
    expect(parseRecheckRequest(body)).toBeNull();
  });
});
