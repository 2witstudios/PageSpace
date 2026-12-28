// @vitest-environment jsdom
import '@/test/imago-setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { SWRConfig } from 'swr';
import { useSocketStore } from '@/stores/useSocketStore';
import { createMockSocket } from '@/test/socket-mocks';
import { connectSocket, dropSocket, realtimeWrapper, type MockSocket } from '@/test/realtime-mocks';

// Every reply of a thread can be reached, the newest first (#3555), and one an undo brought back is shown (#3556).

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
vi.mock('@/components/shared/MessageInput', () => ({
  MessageInput: ({ onSubmit }: { onSubmit: (sent: { content: string; alsoSendToParent: boolean }) => void }) => (
    <button onClick={() => onSubmit({ content: 'on its way', alsoSendToParent: false })}>send</button>
  ),
}));
vi.mock('@/components/shared/MessageReactions', () => ({ MessageReactions: () => null }));
vi.mock('@/components/shared/MessageHoverToolbar', () => ({
  MessageHoverToolbar: ({ canDelete, onDelete }: { canDelete: boolean; onDelete: () => void }) => (canDelete ? <button onClick={onDelete}>delete</button> : null),
}));

import { ThreadPanel } from './ThreadPanel';

const SOURCES = {
  channel: { context: { pageId: 'c1', conversationId: undefined }, author: 'userId', list: '/api/channels/c1/messages', event: 'new_message', stored: (reply: unknown) => reply },
  dm: { context: { conversationId: 'c1' }, author: 'senderId', list: '/api/messages/c1', event: 'new_dm_message', stored: (reply: unknown) => ({ message: reply }) },
} as const;

let socket: MockSocket;
const held = <T,>() => {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
};

describe.each(['channel', 'dm'] as const)('ThreadPanel — a long %s thread', (source) => {
  const { context, author, list, event, stored: inAnswer } = SOURCES[source];
  const reply = (n: number, extra: Record<string, unknown> = {}) => ({
    id: `r${n}`, content: `r${n}`, parentId: 'root', reactions: [], [author]: 'them', ...context,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(), ...extra,
  });
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => reply(from + i));
  const names = (from: number, to: number) => range(from, to).map((r) => r.id);
  let stored: ReturnType<typeof reply>[];
  let single: Record<string, Response>;

  /** Newest page first, as the routes answer with `order=newest`; without it, the oldest. */
  const answer = async (url: string) => {
    const { pathname, searchParams } = new URL(url, 'http://x.test');
    if (pathname !== list) return single[pathname] ?? Response.json({}, { status: 404 });
    if (searchParams.get('parentId') !== 'root') return Response.json({ messages: [], nextCursor: null, hasMore: false, isFollowing: false });
    if (searchParams.get('order') !== 'newest') return Response.json({ messages: stored.slice(0, 50), nextCursor: 'x', hasMore: true, isFollowing: false });
    const before = searchParams.get('cursor')?.split('|')[0];
    const all = stored.filter((r) => !before || r.createdAt < before);
    const messages = all.slice(-50);
    const hasMore = all.length > 50;
    return Response.json({ messages, hasMore, nextCursor: hasMore ? `${messages[0].createdAt}|${messages[0].id}` : null, isFollowing: false });
  };

  const panel = (parentId = 'root', replyCountHint = stored.length) => (
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ThreadPanel
        source={source} contextId="c1" parentId={parentId} currentUserId="me" parentSlot={<p>Parent</p>} replyCountHint={replyCountHint}
        resolveAuthor={() => ({ name: 'Member', image: null })} contextLabel="x" alsoSendToParentLabel="x" onClose={() => {}}
      />
    </SWRConfig>
  );
  const open = async (from: number, to: number) => {
    stored = range(from, to);
    const view = render(panel(), { wrapper: realtimeWrapper(socket) });
    await waitFor(() => expect(shown()).toEqual(names(Math.max(from, to - 49), to)));
    return view;
  };
  const shown = () => screen.queryAllByTestId('text').map((node) => node.textContent);
  const count = () => screen.getByTestId('thread-divider-count').textContent;
  const loadOlder = async () => { await act(async () => fireEvent.click(screen.getByText('Load older replies'))); };
  const live = (name: string, data: unknown) => act(() => socket._trigger(name, data));

  beforeEach(() => {
    localStorage.clear();
    single = {};
    socket = createMockSocket();
    socket.connected = true;
    useSocketStore.setState({ socket: socket as never, connectionStatus: 'connected' });
    mockFetch.mockReset().mockImplementation(answer);
    mockPost.mockReset().mockResolvedValue({});
    mockPatch.mockReset().mockResolvedValue({});
    mockDel.mockReset().mockResolvedValue({});
  });

  it('opens at its newest replies, counts them all, and loads the older ones to the first', async () => {
    await open(1, 120);
    expect(count()).toBe('120 replies');
    await loadOlder();
    expect(shown()).toEqual(names(21, 120));
    await loadOlder();
    expect(shown()).toEqual(names(1, 120));
    expect(count()).toBe('120 replies');
    expect(screen.queryByText('Load older replies')).toBeNull();
  });

  it('keeps live replies, edits and deletions that arrive while older ones are on their way', async () => {
    await open(1, 60);
    const loading = held<Response>();
    mockFetch.mockReturnValueOnce(loading.promise);
    await loadOlder();
    const before = range(1, 10);
    live(event, reply(61));
    live('message_edited', { messageId: 'r2', content: 'r2, edited', editedAt: '2026-01-01T03:00:00Z' });
    live('message_deleted', { messageId: 'r3' });
    await act(async () => loading.resolve(Response.json({ messages: before, nextCursor: null, hasMore: false })));
    expect(shown()).toEqual(['r1', 'r2, edited', ...names(4, 61)]);
  });

  it('shows every reply missed while disconnected, and keeps the older ones and one being sent', async () => {
    await open(1, 60);
    await loadOlder();
    const sending = held<unknown>();
    mockPost.mockReturnValueOnce(sending.promise);
    await act(async () => fireEvent.click(screen.getByText('send')));
    act(() => dropSocket(socket));
    stored = range(1, 170);
    await act(async () => connectSocket(socket));
    await waitFor(() => expect(shown()).toEqual([...names(1, 170), 'on its way']));
    const { clientNonce } = mockPost.mock.calls[0][1] as { clientNonce: string };
    await act(async () => sending.resolve(inAnswer(reply(171, { [author]: 'me', content: 'on its way', clientNonce }))));
    expect(shown()).toEqual([...names(1, 170), 'on its way']);
  });

  it('retires the one send an echo names, not another with the same text', async () => {
    await open(1, 2);
    mockPost.mockReturnValue(new Promise(() => {}));
    await act(async () => fireEvent.click(screen.getByText('send')));
    await act(async () => fireEvent.click(screen.getByText('send')));
    const { clientNonce } = mockPost.mock.calls[1][1] as { clientNonce: string };
    live(event, reply(3, { [author]: 'me', content: 'on its way', clientNonce }));
    expect(shown()).toEqual(['r1', 'r2', 'on its way', 'on its way']);
    expect(screen.getAllByText('sending…')).toHaveLength(1);
  });

  it('does not bring back a reply whose deletion is still on its way', async () => {
    stored = [...range(1, 2), reply(3, { [author]: 'me' })];
    render(panel(), { wrapper: realtimeWrapper(socket) });
    await waitFor(() => expect(shown()).toEqual(names(1, 3)));
    mockDel.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => fireEvent.click(screen.getByText('delete')));
    act(() => dropSocket(socket));
    await act(async () => connectSocket(socket));
    expect(shown()).toEqual(names(1, 2));
  });

  it('shows nothing of one thread in another', async () => {
    const view = await open(1, 60);
    const loading = held<Response>();
    mockFetch.mockReturnValueOnce(loading.promise);
    await loadOlder();
    view.rerender(panel('other', 0));
    expect(shown()).toEqual([]);
    await act(async () => loading.resolve(Response.json({ messages: range(1, 10), nextCursor: null, hasMore: false })));
    expect(shown()).toEqual([]);
    expect(await screen.findByText('Start the thread')).toBeInTheDocument();
  });

  it('says that the replies could not be loaded, and tries again when asked', async () => {
    stored = range(1, 2);
    let busy = true;
    mockFetch.mockImplementation(async (url) => (busy && url.startsWith(list) ? Response.json({ error: 'busy' }, { status: 503 }) : answer(url)));
    render(panel(), { wrapper: realtimeWrapper(socket) });
    const retry = await screen.findByText('Retry');
    busy = false;
    await act(async () => fireEvent.click(retry));
    await waitFor(() => expect(shown()).toEqual(names(1, 2)));
    expect(screen.queryByText('Failed to load replies')).toBeNull();
  });

  it('keeps a Follow made while the replies were being asked for again', async () => {
    await open(1, 2);
    const asked = held<Response>();
    mockFetch.mockImplementation(async (url) => (url.startsWith(`${list}?`) ? asked.promise : Response.json({})));
    act(() => dropSocket(socket));
    await act(async () => connectSocket(socket));
    await act(async () => fireEvent.click(screen.getByLabelText('Follow thread')));
    await act(async () => asked.resolve(await answer(`${list}?parentId=root&order=newest`)));
    expect(screen.getByLabelText('Unfollow thread')).toBeInTheDocument();
  });

  if (source !== 'channel') return;

  const undone = (id: string, parentId: string | null = 'root') => ({ messageId: id, channelId: 'c1', parentId });
  const restore = async (n: number, extra: Record<string, unknown> = {}) => {
    single[`${list}/r${n}`] = Response.json(reply(n, extra));
    await act(async () => { socket._trigger('message_restored', undone(`r${n}`)); });
  };

  it('puts a restored reply back in its place, and an undone edit back to its text', async () => {
    await open(1, 5);
    live('message_deleted', { messageId: 'r3' });
    expect(shown()).toEqual(['r1', 'r2', 'r4', 'r5']);
    await restore(3);
    expect(shown()).toEqual(names(1, 5));
    await restore(4, { content: 'as it was' });
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'as it was', 'r5']);
  });

  it('leaves the replies of another thread, and the channel’s own messages, to them', async () => {
    await open(1, 2);
    mockFetch.mockClear();
    live('message_restored', undone('x', 'another'));
    live('message_restored', undone('y', null));
    live('message_restored', { ...undone('z'), channelId: 'c2' });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(within(document.body).queryAllByTestId('thread-reply')).toHaveLength(2);
  });
});
