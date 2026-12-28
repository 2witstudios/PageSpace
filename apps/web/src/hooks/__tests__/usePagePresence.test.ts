// @vitest-environment jsdom
import '@/test/imago-setup';
/**
 * usePagePresence Hook Tests
 * This hook emits join/leave events only - viewer state updates are
 * handled by usePageTreeSocket.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createMockSocket } from '@/test/socket-mocks';
import { connectSocket, dropSocket, realtimeWrapper, sentOf, type MockSocket } from '@/test/realtime-mocks';

const { mockUseAuth } = vi.hoisted(() => ({ mockUseAuth: vi.fn() }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => mockUseAuth() }));

import { usePagePresence } from '@/hooks/usePagePresence';

const join = (pageId: string) => ['presence:join_page', { pageId }];
const leave = (pageId: string) => ['presence:leave_page', { pageId }];

describe('usePagePresence', () => {
  let socket: MockSocket;
  const sent = () => sentOf(socket, 'presence:join_page', 'presence:leave_page');
  const mount = (pageId: string | null) =>
    renderHook((props: { pageId: string | null }) => usePagePresence(props.pageId), {
      initialProps: { pageId },
      wrapper: realtimeWrapper(socket),
    });

  beforeEach(() => {
    socket = createMockSocket();
    socket.connected = true;
    mockUseAuth.mockReturnValue({ user: { id: 'user-1', name: 'Alice' } });
  });

  it('given a pageId and authenticated user, should join once', () => {
    const { rerender } = mount('page-1');
    rerender({ pageId: 'page-1' });
    expect(sent()).toEqual([join('page-1')]);
  });

  it('given no pageId, should not emit any events', () => {
    mount(null);
    expect(sent()).toEqual([]);
  });

  it('given no user, should not emit any events', () => {
    mockUseAuth.mockReturnValue({ user: null });
    mount('page-1');
    expect(sent()).toEqual([]);
  });

  it('given unmount, should leave, and stay out after a reconnect', () => {
    const { unmount } = mount('page-1');
    unmount();
    connectSocket(socket);
    expect(sent()).toEqual([join('page-1'), leave('page-1')]);
  });

  it('given page changes, should leave the old page and join the new one', () => {
    const { rerender } = mount('page-1');
    rerender({ pageId: 'page-2' });
    expect(sent()).toEqual([join('page-1'), leave('page-1'), join('page-2')]);
  });

  it('given the same socket drops and reconnects, should join again once per reconnect', () => {
    mount('page-1');
    act(() => { dropSocket(socket); connectSocket(socket, 'second'); });
    act(() => { dropSocket(socket); connectSocket(socket, 'third'); });
    expect(sent()).toEqual([join('page-1'), join('page-1'), join('page-1')]);
  });

  it('given mounted before the first connect, should join exactly once when it connects', () => {
    socket.connected = false;
    const { rerender } = mount('page-1');
    expect(sent()).toEqual([]);
    act(() => connectSocket(socket));
    rerender({ pageId: 'page-1' });
    expect(sent()).toEqual([join('page-1')]);
  });
});
