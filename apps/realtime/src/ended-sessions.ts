/**
 * Closes connections whose session has ended: signed out here or on another device, or revoked. A connection made from
 * another session of the same person stays. A session that only ran out while its device refreshed it has not ended
 * (`findEndedSessions`).
 *
 * Asked for by a kick (`session_revoked`), once for each new connection, and for all of them once in a while: that one
 * catches a kick that never came, or a session revoked by something that sends none.
 */
import type { Server } from 'socket.io';
import { findEndedSessions } from '@pagespace/lib/auth/ended-sessions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { SESSION_ENDED_EVENT } from '@pagespace/lib/realtime/session-ended';
import type { AuthSocket } from './per-event-auth';

export const SESSION_SWEEP_INTERVAL_MS = 60_000;

/** Never throws: when the sessions cannot be read, the connections stay for the next look. Answers how many it closed. */
export async function closeEndedSessions(io: Server, socketIds: Iterable<string>): Promise<number> {
  try {
    const open = [...socketIds].flatMap((socketId) => {
      const socket = io.sockets.sockets.get(socketId) as AuthSocket | undefined;
      return socket?.data.session ? [{ socket, session: socket.data.session }] : [];
    });
    if (open.length === 0) return 0;
    const ended = await findEndedSessions(open.map(({ session }) => session));
    const closing = open.filter(({ session }) => ended.has(session.sessionId));
    for (const { socket } of closing) {
      // First, so the browser knows to ask for a new token: socket.io does not reconnect after a close from here.
      socket.emit(SESSION_ENDED_EVENT);
      socket.disconnect();
    }
    if (closing.length > 0) loggers.realtime.info('Closed connections of ended sessions', { count: closing.length });
    return closing.length;
  } catch (error) {
    loggers.realtime.error('Could not look for ended sessions', error instanceof Error ? error : new Error(String(error)));
    return 0;
  }
}

/** Looks through every open connection, one look at a time. */
export function startSessionSweep(io: Server, intervalMs = SESSION_SWEEP_INTERVAL_MS): () => void {
  let isLooking = false;
  const timer = setInterval(() => {
    if (isLooking) return;
    isLooking = true;
    void closeEndedSessions(io, [...io.sockets.sockets.keys()]).finally(() => { isLooking = false; });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
