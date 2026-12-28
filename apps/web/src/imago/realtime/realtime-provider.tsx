'use client';

import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from 'react';
import { getBrowserRealtimeClient, type RealtimeClient, type RealtimeSocket } from './realtime-client';

const RealtimeContext = createContext<RealtimeClient | null>(null);

/** Sockets that have lost a connection, so their next connect is not the tab's first. */
const dropped = new WeakSet<RealtimeSocket>();

/**
 * Keeps the tab connected to realtime while it is mounted (once, in the root
 * layout, so navigation never reconnects) and gives useSocketEvent its
 * socket. `client` is a seam for tests; the page uses the browser's.
 */
export function RealtimeProvider({
  client,
  children,
}: {
  client?: RealtimeClient;
  children: ReactNode;
}) {
  const realtime = client ?? getBrowserRealtimeClient();

  useEffect(() => {
    const socket = realtime.socket();
    const onDrop = () => { dropped.add(socket); };
    socket.on('disconnect', onDrop);
    return () => {
      socket.off('disconnect', onDrop);
      realtime.disconnect();
    };
  }, [realtime]);

  return <RealtimeContext.Provider value={realtime}>{children}</RealtimeContext.Provider>;
}

/**
 * Calls `handler` for every `event` from realtime while the component is
 * mounted. Subscribes once per event name, however often the component
 * re-renders (the latest handler is always the one called), and removes its
 * listener on unmount.
 */
export function useSocketEvent<Args extends unknown[] = unknown[]>(
  event: string,
  handler: (...args: Args) => void,
): void {
  const realtime = useContext(RealtimeContext);
  if (!realtime) throw new Error('useSocketEvent must be used inside <RealtimeProvider>');

  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });

  useEffect(() => {
    const socket = realtime.socket();
    // Payloads are whatever realtime sent; the caller's handler declares their shape.
    const listener = (...args: unknown[]) => latest.current(...(args as Args));
    socket.on(event, listener);
    return () => {
      socket.off(event, listener);
    };
  }, [realtime, event]);
}

/**
 * Calls `handler` when the socket is back after a drop, for asking again for what was sent meanwhile:
 * realtime sends it only once. The tab's first connect does not count, so a page opened with the tab
 * is not asked for twice; one opened while the connection was down is.
 */
export function useSocketReconnected(handler: () => void): void {
  const realtime = useContext(RealtimeContext);
  if (!realtime) throw new Error('useSocketReconnected must be used inside <RealtimeProvider>');
  useSocketEvent('connect', () => {
    if (dropped.has(realtime.socket())) handler();
  });
}

/**
 * Reads this tab's socket id when called, for a write that should not be
 * echoed back as someone else's change (apps/web's X-Socket-ID); undefined
 * while the socket has none.
 */
export function useSocketId(): () => string | undefined {
  const realtime = useContext(RealtimeContext);
  if (!realtime) throw new Error('useSocketId must be used inside <RealtimeProvider>');
  return useCallback(() => realtime.socket().id, [realtime]);
}

/** Opens this tab's connection again, for a caller that knows why realtime closed it. */
export function useReconnect(): () => void {
  const realtime = useContext(RealtimeContext);
  if (!realtime) throw new Error('useReconnect must be used inside <RealtimeProvider>');
  return useCallback(() => {
    const socket = realtime.socket();
    if (!socket.connected) socket.connect();
  }, [realtime]);
}

/** realtime's event for joining a drive's room (apps/realtime/src/index.ts). */
export const JOIN_DRIVE = 'join_drive';

/**
 * Keeps this tab in `driveId`'s realtime room while mounted, where page
 * events for the drive are sent: joins once the socket is connected and again
 * after every reconnect, since realtime forgets a socket's rooms when it
 * drops. Realtime checks drive access itself. Like classic, the room is not
 * left on unmount or on a drive switch: other hooks may share it, and handlers
 * filter events by drive.
 */
export function useDriveRoom(driveId: string | null): void {
  const realtime = useContext(RealtimeContext);
  if (!realtime) throw new Error('useDriveRoom must be used inside <RealtimeProvider>');

  useEffect(() => {
    if (driveId === null) return;
    const socket = realtime.socket();
    const join = () => {
      socket.emit(JOIN_DRIVE, driveId);
    };
    if (socket.connected) join();
    socket.on('connect', join);
    return () => {
      socket.off('connect', join);
    };
  }, [realtime, driveId]);
}

/** The pair of realtime events that enter and leave one kind of room. */
export type RoomEvents = {
  readonly join: string;
  readonly leave: string;
  /** What both events carry for a room's id; the id itself when absent. */
  readonly payload?: (id: string) => unknown;
};

/** A channel page's room, where its posts are broadcast as `new_message` (apps/realtime/src/index.ts). */
export const CHANNEL_ROOM: RoomEvents = { join: 'join_channel', leave: 'leave_channel' };

/** A page's activity room (apps/realtime/src/index.ts). Losing the page puts the viewer out of it. */
export const PAGE_ACTIVITY_ROOM: RoomEvents = { join: 'join_activity_page', leave: 'leave_activity_page' };

/** A drive's activity room (apps/realtime/src/index.ts). */
export const DRIVE_ACTIVITY_ROOM: RoomEvents = { join: 'join_activity_drive', leave: 'leave_activity_drive' };

/** Being listed among a page's viewers: not a room, but entered, dropped and left as one (apps/realtime/src/index.ts). */
export const PAGE_PRESENCE: RoomEvents = {
  join: 'presence:join_page',
  leave: 'presence:leave_page',
  payload: (pageId) => ({ pageId }),
};

/** A DM conversation's room, where its messages are broadcast as `new_dm_message` (apps/realtime/src/index.ts). */
export const DM_ROOM: RoomEvents = { join: 'join_dm_conversation', leave: 'leave_dm_conversation' };

/**
 * How many mounted hooks hold each room of a socket. A tab has one socket and realtime one membership
 * for it, so a leave sent for one of two holders would put the other out as well (closing a page's
 * history would silence the access guard, which listens in the same activity room). Joining twice is
 * harmless, so only the leave waits for the last holder.
 */
const holders = new WeakMap<RealtimeSocket, Map<string, number>>();

const holdRoom = (socket: RealtimeSocket, leave: string, id: string): void => {
  const held = holders.get(socket) ?? new Map<string, number>();
  holders.set(socket, held);
  const key = `${leave} ${id}`;
  held.set(key, (held.get(key) ?? 0) + 1);
};

/** Gives up one hold on a room; true when it was the last. */
const releaseRoom = (socket: RealtimeSocket, leave: string, id: string): boolean => {
  const held = holders.get(socket);
  const key = `${leave} ${id}`;
  const left = (held?.get(key) ?? 1) - 1;
  if (left > 0) held?.set(key, left);
  else held?.delete(key);
  return left <= 0;
};

const idItself = (id: string): unknown => id;

/**
 * Keeps this tab in the realtime room `id` names while mounted: joins once
 * connected and again after every reconnect, since realtime forgets a
 * socket's rooms when it drops, and leaves when the room closes or changes,
 * as classic's channel and DM views do. Realtime checks the viewer may join.
 * A null id names no room yet: nothing is joined until it does.
 */
export function useRoom({ join, leave, payload = idItself }: RoomEvents, id: string | null): void {
  const realtime = useContext(RealtimeContext);
  if (!realtime) throw new Error('useRoom must be used inside <RealtimeProvider>');

  useEffect(() => {
    if (id === null) return;
    const socket = realtime.socket();
    const enter = () => {
      socket.emit(join, payload(id));
    };
    holdRoom(socket, leave, id);
    if (socket.connected) enter();
    socket.on('connect', enter);
    return () => {
      socket.off('connect', enter);
      // A dropped socket is in no room; a queued leave would only reach the next one.
      if (releaseRoom(socket, leave, id) && socket.connected) socket.emit(leave, payload(id));
    };
  }, [realtime, join, leave, payload, id]);
}

/**
 * useRoom for a set of rooms of one kind: a task tree's lists, whose writes
 * are each broadcast to the page of the list they land in. When the set
 * changes only the difference is joined or left, so a room that stays (the
 * root list) is never dropped and re-entered, which would miss what is sent
 * while realtime checks the join again. Every room is joined again after a
 * reconnect, and all are left on unmount.
 */
export function useRooms({ join, leave, payload = idItself }: RoomEvents, ids: readonly string[]): void {
  const realtime = useContext(RealtimeContext);
  if (!realtime) throw new Error('useRooms must be used inside <RealtimeProvider>');
  const key = [...new Set(ids)].sort().join('\n');
  const joined = useRef<ReadonlySet<string>>(new Set());

  // Entering and leaving as the set changes.
  useEffect(() => {
    const socket = realtime.socket();
    const next = new Set(key === '' ? [] : key.split('\n'));
    for (const id of joined.current) {
      if (!next.has(id) && releaseRoom(socket, leave, id) && socket.connected) socket.emit(leave, payload(id));
    }
    for (const id of next) {
      if (joined.current.has(id)) continue;
      holdRoom(socket, leave, id);
      if (socket.connected) socket.emit(join, payload(id));
    }
    joined.current = next;
  }, [realtime, join, leave, payload, key]);

  // Every room again after a reconnect, since realtime forgets them; all of them left on unmount.
  useEffect(() => {
    const socket = realtime.socket();
    const enter = () => {
      for (const id of joined.current) socket.emit(join, payload(id));
    };
    socket.on('connect', enter);
    return () => {
      socket.off('connect', enter);
      for (const id of joined.current) {
        if (releaseRoom(socket, leave, id) && socket.connected) socket.emit(leave, payload(id));
      }
      joined.current = new Set();
    };
  }, [realtime, join, leave, payload]);
}
