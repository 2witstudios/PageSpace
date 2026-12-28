// @vitest-environment jsdom
import '@/test/imago-setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createMockSocket } from '@/test/socket-mocks';
import { connectSocket, dropSocket, realtimeWrapper, sentOf, type MockSocket } from '@/test/realtime-mocks';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';

let socket: MockSocket;
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => socket }));

import { useDocument } from '@/hooks/useDocument';
import { usePageContentSocket } from '@/hooks/usePageContentSocket';

type Props = { pageId: string; driveId: string | undefined; enabled?: boolean };

describe('usePageContentSocket', () => {
  const onContentUpdated = vi.fn();
  const mount = (initialProps: Props) =>
    renderHook((props: Props) => usePageContentSocket(props.pageId, props.driveId, { onContentUpdated, enabled: props.enabled }), {
      initialProps,
      wrapper: realtimeWrapper(socket),
    });
  const drives = () => sentOf(socket, 'join_drive', 'leave_drive');

  beforeEach(() => {
    onContentUpdated.mockClear();
    socket = createMockSocket();
    socket.connected = true;
  });

  it('given the same socket reconnects, should join again and ask for the content it may have missed', () => {
    mount({ pageId: 'page-1', driveId: 'drive-1' });
    expect(onContentUpdated).not.toHaveBeenCalled();
    act(() => dropSocket(socket));
    act(() => connectSocket(socket));
    expect(drives()).toEqual([['join_drive', 'drive-1'], ['join_drive', 'drive-1']]);
    expect(onContentUpdated).toHaveBeenCalledTimes(1);
  });

  it('given mounted before the first connect, should join once connected, and once', () => {
    socket.connected = false;
    const { rerender } = mount({ pageId: 'page-1', driveId: 'drive-1' });
    expect(drives()).toEqual([]);
    act(() => connectSocket(socket));
    rerender({ pageId: 'page-1', driveId: 'drive-1' });
    expect(drives()).toEqual([['join_drive', 'drive-1']]);
    // The tab's first connection: the page was asked for a moment ago.
    expect(onContentUpdated).not.toHaveBeenCalled();
  });

  it('given a page opened while the connection was down, should ask for its content once it is back', () => {
    const { unmount } = mount({ pageId: 'page-1', driveId: 'drive-1' });
    act(() => dropSocket(socket));
    mount({ pageId: 'page-2', driveId: 'drive-1' });
    unmount();
    act(() => connectSocket(socket));
    expect(onContentUpdated).toHaveBeenCalledTimes(1);
  });

  it('given another page of the same drive, should not join again', () => {
    const { rerender } = mount({ pageId: 'page-1', driveId: 'drive-1' });
    rerender({ pageId: 'page-2', driveId: 'drive-1' });
    expect(drives()).toEqual([['join_drive', 'drive-1']]);
  });

  // The tree, the calendar and the access guard listen in the same drive room on this socket.
  it('given another drive, then unmounting, should not put the other listeners out of the drive room', () => {
    const { rerender, unmount } = mount({ pageId: 'page-1', driveId: 'drive-1' });
    rerender({ pageId: 'page-2', driveId: 'drive-2' });
    unmount();
    dropSocket(socket);
    connectSocket(socket);
    expect(drives()).toEqual([['join_drive', 'drive-1'], ['join_drive', 'drive-2']]);
    expect(onContentUpdated).not.toHaveBeenCalled();
  });

  it('given it is not enabled, should neither join nor refresh', () => {
    mount({ pageId: 'page-1', driveId: 'drive-1', enabled: false });
    act(() => { dropSocket(socket); connectSocket(socket); });
    expect(drives()).toEqual([]);
    expect(onContentUpdated).not.toHaveBeenCalled();
  });

  it('given updates, should pass on this page’s, not another page’s nor an echo of this connection’s own write', () => {
    mount({ pageId: 'page-1', driveId: 'drive-1' });
    act(() => { dropSocket(socket); connectSocket(socket, 'after-reconnect'); });
    onContentUpdated.mockClear();
    act(() => {
      socket._trigger('page:content-updated', { pageId: 'page-2' });
      socket._trigger('page:content-updated', { pageId: 'page-1', socketId: 'after-reconnect' });
    });
    expect(onContentUpdated).not.toHaveBeenCalled();
    act(() => socket._trigger('page:content-updated', { pageId: 'page-1', socketId: 'someone-else' }));
    expect(onContentUpdated).toHaveBeenCalledTimes(1);
  });

  it('given unsaved typing when the socket reconnects, should not replace it with the server’s copy', () => {
    const store = useDocumentManagerStore.getState();
    store.clearAllDocuments();
    store.upsertDocument('page-1', 'saved', 'html', 1);
    store.upsertDocument('page-2', 'saved', 'html', 1);
    const mountDocument = (pageId: string) => renderHook(() => {
      const document = useDocument(pageId);
      usePageContentSocket(pageId, 'drive-1', { onContentUpdated: () => document.updateContentFromServer('from the server', 2, 'html') });
      return document;
    }, { wrapper: realtimeWrapper(socket) });
    const typing = mountDocument('page-1');
    mountDocument('page-2');
    act(() => typing.result.current.updateContent('half a sent'));
    act(() => { dropSocket(socket); connectSocket(socket); });
    const contentOf = (pageId: string) => useDocumentManagerStore.getState().documents.get(pageId)?.content;
    expect([contentOf('page-1'), contentOf('page-2')]).toEqual(['half a sent', 'from the server']);
    store.clearAllDocuments();
  });
});
