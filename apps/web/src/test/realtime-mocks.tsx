import type { ReactNode } from 'react';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { createMockSocket } from './socket-mocks';

export type MockSocket = ReturnType<typeof createMockSocket>;

/** Gives what it wraps `socket` as the tab's one realtime socket. */
export const realtimeWrapper = (socket: MockSocket) => {
  const client = { socket: () => socket, disconnect: () => {} };
  return function Realtime({ children }: { children: ReactNode }) {
    return <RealtimeProvider client={client}>{children}</RealtimeProvider>;
  };
};

/** The connection drops; socket.io keeps the Socket object and takes its id away. */
export const dropSocket = (socket: MockSocket) => {
  socket.connected = false;
  socket._trigger('disconnect', 'transport close');
};

/** The SAME Socket object connects (again), under the id of its new connection. */
export const connectSocket = (socket: MockSocket, id = 'next-socket-id') => {
  socket.connected = true;
  socket.id = id;
  socket._trigger('connect');
};

/** What was sent to realtime, in order, for the given events. */
export const sentOf = (socket: MockSocket, ...events: string[]): unknown[][] =>
  socket.emit.mock.calls.filter(([event]) => events.includes(event as string));
