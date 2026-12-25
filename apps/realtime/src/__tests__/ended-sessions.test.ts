/** Closing the connections of ended sessions: which are closed, and that a failed look closes none. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'socket.io';

const findEndedSessions = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/auth/ended-sessions', () => ({ findEndedSessions }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { realtime: { info: vi.fn(), error: vi.fn() } } }));

import { loggers } from '@pagespace/lib/logging/logger-config';
import { closeEndedSessions, startSessionSweep } from '../ended-sessions';

const connection = (sessionId?: string) => {
  const calls: string[] = [];
  return {
    calls,
    data: { session: sessionId ? { sessionId, userId: 'user-1', deviceId: `device-of-${sessionId}` } : undefined },
    emit: (event: string) => calls.push(event),
    disconnect: () => calls.push('closed'),
  };
};
const server = (open: Record<string, ReturnType<typeof connection>>) =>
  ({ sockets: { sockets: new Map(Object.entries(open)) } }) as unknown as Server;

const TOLD_AND_CLOSED = ['session_ended', 'closed'];

beforeEach(() => {
  vi.clearAllMocks();
  findEndedSessions.mockResolvedValue(new Set(['ended']));
});

describe('closeEndedSessions', () => {
  it('tells and closes every connection of the ended session, and leaves the one of a live session', async () => {
    const open = { a: connection('ended'), b: connection('ended'), c: connection('live') };
    expect(await closeEndedSessions(server(open), ['a', 'b', 'c'])).toBe(2);
    expect([open.a.calls, open.b.calls, open.c.calls]).toEqual([TOLD_AND_CLOSED, TOLD_AND_CLOSED, []]);
    expect(findEndedSessions.mock.calls[0][0]).toContainEqual({ sessionId: 'live', userId: 'user-1', deviceId: 'device-of-live' });
  });

  it('looks only at the connections it was given', async () => {
    const open = { a: connection('ended'), b: connection('ended') };
    await closeEndedSessions(server(open), ['a']);
    expect([open.a.calls, open.b.calls]).toEqual([TOLD_AND_CLOSED, []]);
  });

  it('reads nothing when none of them is open or holds a session', async () => {
    expect(await closeEndedSessions(server({ a: connection() }), ['a', 'gone'])).toBe(0);
    expect(findEndedSessions).not.toHaveBeenCalled();
  });

  it.each([new Error('db down'), 'db down'])('closes nothing when the sessions cannot be read', async (failure) => {
    findEndedSessions.mockRejectedValue(failure);
    const open = { a: connection('ended') };
    expect(await closeEndedSessions(server(open), ['a'])).toBe(0);
    expect(open.a.calls).toEqual([]);
    expect(loggers.realtime.error).toHaveBeenCalledWith('Could not look for ended sessions', expect.any(Error));
  });
});

describe('startSessionSweep', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('looks at every connection each time, one look at a time, until it is stopped', async () => {
    const open = { a: connection('ended'), b: connection('live') };
    let answer: (ended: Set<string>) => void = () => {};
    findEndedSessions.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const stop = startSessionSweep(server(open), 1000);

    await vi.advanceTimersByTimeAsync(3000);
    expect(findEndedSessions).toHaveBeenCalledTimes(1);
    answer(new Set(['ended']));
    await vi.advanceTimersByTimeAsync(1000);
    expect(findEndedSessions).toHaveBeenCalledTimes(2);
    expect([open.a.calls.slice(0, 2), open.b.calls]).toEqual([TOLD_AND_CLOSED, []]);

    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(findEndedSessions).toHaveBeenCalledTimes(2);
  });
});
