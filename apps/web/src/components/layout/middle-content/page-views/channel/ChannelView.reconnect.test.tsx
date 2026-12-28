// @vitest-environment jsdom
import '@/test/imago-setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { create } from 'zustand';
import { createMockSocket } from '@/test/socket-mocks';
import { connectSocket, dropSocket, realtimeWrapper, sentOf, type MockSocket } from '@/test/realtime-mocks';

// A server the test can change while the channel's socket is down, paged as the messages route pages it.

const mockUser = { id: 'me', name: 'Me', image: null };
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: mockUser }) }));
vi.mock('@/hooks/usePermissions', () => ({
  usePermissions: () => ({ permissions: { canEdit: true, canView: true } }),
  getPermissionErrorMessage: () => 'no',
}));
vi.mock('@/hooks/useMobile', () => ({ useMobile: () => false }));
vi.mock('@/stores/useNotificationStore', () => ({ refetchNotificationsIfMarkedRead: () => {} }));

const { store } = vi.hoisted(() => ({ store: { use: null as unknown as (selector: (state: unknown) => unknown) => unknown } }));
vi.mock('@/stores/useSocketStore', () => ({ useSocketStore: (selector: (state: unknown) => unknown) => store.use(selector) }));

const { mockFetch, mockPost, mockPatch, mockDel } = vi.hoisted(() => ({
  mockFetch: vi.fn<(url: string) => Promise<Response>>(),
  mockPost: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
  mockPatch: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
  mockDel: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
}));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: mockFetch, post: mockPost, patch: mockPatch, del: mockDel }));

vi.mock('@/components/ai/ui/conversation', () => ({
  Conversation: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ConversationContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ConversationScrollButton: () => null,
}));
vi.mock('@/components/messages/RichText', () => ({
  RichText: ({ content }: { content: string }) => <span data-testid="text">{content}</span>,
  addHardLineBreaks: (content: string) => content,
}));
vi.mock('@/components/messages/MessageLinkPreviews', () => ({ MessageLinkPreviews: () => null }));
vi.mock('@/components/shared/MessageHoverToolbar', () => ({
  MessageHoverToolbar: ({ canDelete, onDelete }: { canDelete: boolean; onDelete: () => void }) =>
    canDelete ? <button aria-label="Delete message" onClick={onDelete} /> : null,
}));
vi.mock('@/components/shared/PageWebhooksDialog', () => ({ PageWebhooksDialog: () => null }));
vi.mock('@/components/shared/MessageInput', () => ({
  MessageInput: ({ onSubmit }: { onSubmit: (sent: { content: string; attachments: [] }) => void }) => (
    <button onClick={() => onSubmit({ content: 'on its way', attachments: [] })}>send</button>
  ),
}));

import ChannelView from './ChannelView';

const message = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `m${n}`, pageId: 'c1', userId: 'them', content: `m${n}`, parentId: null, reactions: [], attachments: [],
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(), user: { id: 'them', name: 'Sam', image: null }, ...extra,
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => message(from + i));
const names = (from: number, to: number) => range(from, to).map((m) => m.id);

let socket: MockSocket;
let stored: ReturnType<typeof message>[];
const answer = async (url: string) => {
  const { pathname, searchParams } = new URL(url, 'http://x.test');
  const before = searchParams.get('cursor')?.split('|')[0];
  const all = stored.filter((m) => pathname.includes(`/${m.pageId}/`) && (!before || m.createdAt < before));
  const page = all.slice(-50);
  const hasMore = all.length > 50;
  return Response.json({ messages: page, hasMore, nextCursor: hasMore ? `${page[0].createdAt}|${page[0].id}` : null, lastReadAt: null });
};

const page = (id = 'c1') => <ChannelView page={{ id, driveId: 'd1', title: 'Launch' }} />;
const open = () => render(page(), { wrapper: realtimeWrapper(socket) });
const shown = () => screen.queryAllByTestId('text').map((node) => node.textContent);
const rowOf = (id: string) => document.querySelector(`[data-message-id="${id}"]`);
const reconnect = async () => { await act(async () => connectSocket(socket)); };
const drop = () => act(() => dropSocket(socket));
const live = (event: string, data: unknown) => act(() => socket._trigger(event, data));
const loadOlder = async () => { await act(async () => fireEvent.click(screen.getByText('Load older messages'))); };
const reads = () => mockPost.mock.calls.filter(([url]) => url.endsWith('/read')).length;
const held = <T,>() => {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
};

describe('ChannelView — reconnecting on the same socket', () => {
  beforeEach(() => {
    localStorage.clear();
    socket = createMockSocket();
    socket.connected = true;
    const status = create(() => ({ socket, connectionStatus: 'connected', connect: () => {} }));
    store.use = status as unknown as typeof store.use;
    socket.on('connect', () => status.setState({ connectionStatus: 'connected' }));
    socket.on('disconnect', () => status.setState({ connectionStatus: 'disconnected' }));
    stored = [message(1), message(2)];
    mockFetch.mockReset().mockImplementation(answer);
    mockPost.mockReset().mockResolvedValue({});
    mockPatch.mockReset().mockResolvedValue({});
    mockDel.mockReset().mockResolvedValue({});
  });
  afterEach(() => { vi.useRealTimers(); });

  it('loads once when opened before the tab’s first connect', async () => {
    socket.connected = false;
    open();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2']));
    await reconnect();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentOf(socket, 'join_channel')).toEqual([['join_channel', 'c1']]);
  });

  it('joins the room again before it asks, also after moving to another channel', async () => {
    const view = open();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2']));
    stored = [...stored, message(1, { id: 'other', pageId: 'c2', content: 'other' })];
    view.rerender(page('c2'));
    await waitFor(() => expect(shown()).toEqual(['other']));
    drop();
    socket.emit.mockClear();
    mockFetch.mockClear();
    await reconnect();
    expect(sentOf(socket, 'join_channel')).toEqual([['join_channel', 'c2']]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(socket.emit.mock.invocationCallOrder[0]).toBeLessThan(mockFetch.mock.invocationCallOrder[0]);
  });

  it('shows what was sent, edited, deleted and answered while disconnected, and a redelivery once', async () => {
    stored = [message(1), message(2), message(3)];
    open();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2', 'm3']));
    drop();
    stored = [message(1, { content: 'edited' }), message(3, { replyCount: 4, lastReplyAt: '2026-01-01T01:00:00Z' }), message(4)];
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(['edited', 'm3', 'm4']));
    expect(screen.getByTestId('thread-footer-m3')).toHaveTextContent('4 replies');
    live('new_message', message(4));
    expect(shown()).toEqual(['edited', 'm3', 'm4']);
  });

  it('keeps older pages, the rows on screen and the load-older cursor', async () => {
    stored = range(1, 160);
    open();
    await waitFor(() => expect(shown()).toEqual(names(111, 160)));
    await loadOlder();
    await waitFor(() => expect(shown()).toEqual(names(61, 160)));
    const reading = rowOf('m70');
    drop();
    stored = range(1, 165);
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(names(61, 165)));
    expect(rowOf('m70')).toBe(reading);
    await loadOlder();
    await waitFor(() => expect(shown()).toEqual(names(11, 165)));
  });

  it('pages back over a gap longer than one page', async () => {
    stored = range(1, 60);
    open();
    await waitFor(() => expect(shown()).toEqual(names(11, 60)));
    drop();
    stored = range(1, 190);
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(names(11, 190)));
  });

  it('does not take a live message or its own answered send for the join', async () => {
    stored = range(1, 60);
    open();
    await waitFor(() => expect(shown()).toEqual(names(11, 60)));
    drop();
    const mine = message(170, { userId: 'me', content: 'on its way' });
    mockPost.mockResolvedValueOnce(mine);
    await act(async () => fireEvent.click(screen.getByText('send')));
    stored = [...range(1, 169), mine, message(171)];
    const loading = held<Response>();
    mockFetch.mockReturnValueOnce(loading.promise);
    await reconnect();
    live('new_message', message(171));
    await act(async () => loading.resolve(await answer('/api/channels/c1/messages')));
    await waitFor(() => expect(shown()).toEqual([...names(11, 169), 'on its way', 'm171']));
  });

  it('starts again from the latest page when the gap is past the bound, and pages older from there', async () => {
    stored = range(1, 60);
    open();
    await waitFor(() => expect(shown()).toEqual(names(11, 60)));
    drop();
    stored = range(1, 900);
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(names(851, 900)));
    await loadOlder();
    await waitFor(() => expect(shown()).toEqual(names(801, 900)));
  });

  it('ignores an older page still on its way when it starts again', async () => {
    stored = range(1, 60);
    open();
    await waitFor(() => expect(shown()).toEqual(names(11, 60)));
    const older = held<Response>();
    mockFetch.mockReturnValueOnce(older.promise);
    await loadOlder();
    drop();
    stored = range(1, 900);
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(names(851, 900)));
    await act(async () => older.resolve(Response.json({ messages: range(1, 10), nextCursor: null, hasMore: false })));
    expect(shown()).toEqual(names(851, 900));
    expect(screen.getByText('Load older messages')).toBeEnabled();
  });

  it('keeps a message being sent, and shows it once when the server already has it', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2']));
    const sending = held<unknown>();
    mockPost.mockReturnValueOnce(sending.promise);
    await act(async () => fireEvent.click(screen.getByText('send')));
    drop();
    stored = [...stored, message(3)];
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2', 'm3', 'on its way']));
    drop();
    const mine = message(4, { userId: 'me', content: 'on its way' });
    stored = [...stored, mine];
    await reconnect();
    await waitFor(() => expect(rowOf('m4')).not.toBeNull());
    expect(shown()).toEqual(['m1', 'm2', 'm3', 'on its way']);
    await act(async () => sending.resolve(mine));
    expect(shown()).toEqual(['m1', 'm2', 'm3', 'on its way']);
  });

  it('keeps what happens live while the missed messages are on their way', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2']));
    drop();
    const before = [...stored, message(3)];
    const loading = held<Response>();
    mockFetch.mockReturnValueOnce(loading.promise);
    await reconnect();
    live('new_message', message(4));
    live('message_edited', { messageId: 'm3', content: 'm3, edited', editedAt: '2026-01-01T01:00:00Z' });
    live('message_deleted', { messageId: 'm2' });
    await act(async () => loading.resolve(Response.json({ messages: before, nextCursor: null, hasMore: false })));
    expect(shown()).toEqual(['m1', 'm3, edited', 'm4']);
  });

  it('does not bring back a message whose deletion is still on its way', async () => {
    stored = [message(1), message(2, { userId: 'me' })];
    open();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2']));
    mockDel.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(rowOf('m2')!.querySelector('[aria-label="Delete message"]')!);
    expect(shown()).toEqual(['m1']);
    drop();
    stored = [...stored, message(3)];
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm3']));
  });

  it('asks again when catching up fails', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2']));
    drop();
    stored = [...stored, message(3)];
    vi.useFakeTimers();
    mockFetch.mockResolvedValueOnce(Response.json({ error: 'busy' }, { status: 503 })).mockRejectedValueOnce(new Error('offline'));
    await reconnect();
    expect(shown()).toEqual(['m1', 'm2']);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(shown()).toEqual(['m1', 'm2', 'm3']);
  });

  it('still closes the whole gap when a live message arrives before the second try', async () => {
    stored = range(1, 60);
    open();
    await waitFor(() => expect(shown()).toEqual(names(11, 60)));
    drop();
    stored = range(1, 170);
    vi.useFakeTimers();
    mockFetch.mockRejectedValueOnce(new Error('offline'));
    await reconnect();
    stored = range(1, 171);
    live('new_message', message(171));
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(shown()).toEqual(names(11, 171));
  });

  it('keeps the list and stops asking when the server refuses', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2']));
    drop();
    vi.useFakeTimers();
    mockFetch.mockClear().mockResolvedValue(Response.json({ error: 'no' }, { status: 403 }));
    await reconnect();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(shown()).toEqual(['m1', 'm2']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('loads a channel whose first load was lost with the connection', async () => {
    mockFetch.mockReturnValueOnce(new Promise(() => {}));
    open();
    drop();
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2']));
  });

  it('does not put one channel’s late answer into another', async () => {
    const view = open();
    await waitFor(() => expect(shown()).toEqual(['m1', 'm2']));
    stored = [...stored, message(1, { id: 'other', pageId: 'c2', content: 'other' })];
    drop();
    const loading = held<Response>();
    mockFetch.mockReturnValueOnce(loading.promise);
    await reconnect();
    view.rerender(page('c2'));
    await waitFor(() => expect(shown()).toEqual(['other']));
    await act(async () => loading.resolve(Response.json({ messages: range(1, 9), nextCursor: null, hasMore: false })));
    expect(shown()).toEqual(['other']);
  });

  it('marks the channel read for messages it missed, and not when it missed none', async () => {
    open();
    await waitFor(() => expect(reads()).toBe(1));
    vi.useFakeTimers();
    drop();
    await reconnect();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(reads()).toBe(1);
    drop();
    stored = [...stored, message(3)];
    await reconnect();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(shown()).toEqual(['m1', 'm2', 'm3']);
    expect(reads()).toBe(2);
  });
});

