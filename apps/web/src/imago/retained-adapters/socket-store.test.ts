import { expect, it, vi } from 'vitest';
import { useSocketStore } from '@/stores/useSocketStore';
const client = vi.hoisted(() => ({ socket: vi.fn() }));
vi.mock('@/imago/realtime/realtime-client', () => ({ getBrowserRealtimeClient: () => client }));
const connection = () => ({ connected: false, on: vi.fn(), off: vi.fn(), disconnect: vi.fn() });
it('shares the host socket, binds status once, and removes obsolete listeners without disconnecting it', async () => {
  const first = connection(); const second = connection();
  client.socket.mockReturnValue(first);
  await useSocketStore.getState().connect();
  await useSocketStore.getState().connect(true);
  expect(first.on).toHaveBeenCalledTimes(2);
  expect(useSocketStore.getState().getSocket()).toBe(first);
  client.socket.mockReturnValue(second);
  await useSocketStore.getState().connect();
  expect(first.off).toHaveBeenCalledTimes(2);
  expect(second.on).toHaveBeenCalledTimes(2);
  useSocketStore.getState().disconnect();
  expect(first.disconnect).not.toHaveBeenCalled();
  expect(second.disconnect).not.toHaveBeenCalled();
});

it('follows the socket it is bound to', async () => {
  const socket = connection();
  client.socket.mockReturnValue(socket);
  await useSocketStore.getState().connect();
  expect(useSocketStore.getState().connectionStatus).toBe('connecting');
  const fire = (event: string, connected: boolean) => {
    socket.connected = connected;
    socket.on.mock.calls.filter(([name]) => name === event).forEach(([, listener]) => listener());
  };
  fire('connect', true);
  expect(useSocketStore.getState().connectionStatus).toBe('connected');
  fire('disconnect', false);
  expect(useSocketStore.getState().connectionStatus).toBe('disconnected');
});
