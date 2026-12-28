// @vitest-environment jsdom
import '@/test/imago-setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createMockSocket } from '@/test/socket-mocks';
import { connectSocket, dropSocket, realtimeWrapper, sentOf, type MockSocket } from '@/test/realtime-mocks';

let socket: MockSocket;
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => socket }));

import { useActivitySocket, type ActivityContext } from '@/hooks/useActivitySocket';

type Props = { context: ActivityContext; contextId: string | null; driveId?: string | null; pageId?: string | null };

describe('useActivitySocket', () => {
  const onActivityLogged = vi.fn();
  const mount = (initialProps: Props) =>
    renderHook((props: Props) => useActivitySocket({ ...props, onActivityLogged }), {
      initialProps,
      wrapper: realtimeWrapper(socket),
    });
  const activity = () =>
    sentOf(socket, 'join_activity_page', 'leave_activity_page', 'join_activity_drive', 'leave_activity_drive');
  const drives = () => sentOf(socket, 'join_drive', 'leave_drive');

  beforeEach(() => {
    vi.useFakeTimers();
    onActivityLogged.mockClear();
    socket = createMockSocket();
    socket.connected = true;
  });
  afterEach(() => vi.useRealTimers());

  it('given the same socket reconnects, should join both rooms again and refetch once', () => {
    mount({ context: 'page', contextId: 'page-1', driveId: 'drive-1', pageId: 'page-1' });
    act(() => { dropSocket(socket); connectSocket(socket); });
    expect(activity()).toEqual([['join_activity_page', 'page-1'], ['join_activity_page', 'page-1']]);
    expect(drives()).toEqual([['join_drive', 'drive-1'], ['join_drive', 'drive-1']]);
    act(() => { vi.advanceTimersByTime(300); });
    expect(onActivityLogged).toHaveBeenCalledTimes(1);
  });

  it('given mounted before the first connect, should join once connected, and once', () => {
    socket.connected = false;
    const { rerender } = mount({ context: 'drive', contextId: 'drive-1', driveId: 'drive-1' });
    expect([...activity(), ...drives()]).toEqual([]);
    act(() => connectSocket(socket));
    rerender({ context: 'drive', contextId: 'drive-1', driveId: 'drive-1' });
    expect(activity()).toEqual([['join_activity_drive', 'drive-1']]);
    expect(drives()).toEqual([['join_drive', 'drive-1']]);
  });

  it('given the page changes then unmounts, should leave each room once', () => {
    const { rerender, unmount } = mount({ context: 'page', contextId: 'page-1' });
    rerender({ context: 'page', contextId: 'page-2' });
    unmount();
    connectSocket(socket);
    expect(activity()).toEqual([
      ['join_activity_page', 'page-1'],
      ['leave_activity_page', 'page-1'],
      ['join_activity_page', 'page-2'],
      ['leave_activity_page', 'page-2'],
    ]);
  });

  it('given activity in its own page only, should refetch', () => {
    mount({ context: 'page', contextId: 'page-1' });
    act(() => { socket._trigger('activity:logged', { pageId: 'page-2' }); vi.advanceTimersByTime(300); });
    expect(onActivityLogged).not.toHaveBeenCalled();
    act(() => { socket._trigger('activity:logged', { pageId: 'page-1' }); vi.advanceTimersByTime(300); });
    expect(onActivityLogged).toHaveBeenCalledTimes(1);
  });
});
