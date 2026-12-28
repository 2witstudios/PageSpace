// @vitest-environment jsdom
import '@/test/imago-setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { SWRConfig } from 'swr';
import { createMockSocket } from '@/test/socket-mocks';
import { connectSocket, dropSocket, realtimeWrapper, sentOf, type MockSocket } from '@/test/realtime-mocks';

// A server the test can change while the page's socket is down.

let conversationId = 'conv-1';
vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ conversationId }),
}));

let mockUser = { id: 'user-me', name: 'Me', email: 'me@x.test', image: null };
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: mockUser }) }));

let socket: MockSocket;
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => socket }));

const { mockFetch, mockPost } = vi.hoisted(() => ({
  mockFetch: vi.fn<(url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>>(),
  mockPost: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
}));
vi.mock('@/lib/auth/auth-fetch', () => ({
  post: mockPost,
  patch: vi.fn(async () => ({})),
  del: vi.fn(async () => ({})),
  fetchWithAuth: mockFetch,
}));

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
vi.mock('@/components/layout/middle-content/page-views/channel/ChannelInput', () => {
  const Mock = React.forwardRef<unknown, { value: string; onChange: (v: string) => void; onSend: () => void }>(
    ({ value, onChange, onSend }, _ref) => (
      <>
        <input aria-label="message" value={value} onChange={(e) => onChange(e.target.value)} />
        <button onClick={() => onSend()}>send</button>
      </>
    ),
  );
  Mock.displayName = 'MockChannelInput';
  return { ChannelInput: Mock };
});

import InboxDMPage from './page';

const message = (id: string, minute: number, extra: Record<string, unknown> = {}) => ({
  id, conversationId: 'conv-1', senderId: 'user-other', content: id, isRead: false, readAt: null, isEdited: false, editedAt: null,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), parentId: null, reactions: [], ...extra,
});

let stored: ReturnType<typeof message>[];
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const answer = async (url: string) => url.includes('/conversations/')
  ? ok({ conversation: { id: conversationId, participant1Id: 'user-me', participant2Id: 'user-other', otherUser: { id: 'user-other', name: 'Bob', email: 'b@x.test', image: null, username: 'bob', displayName: 'Bob', avatarUrl: null } } })
  : ok({ messages: stored.filter((m) => url.endsWith(m.conversationId)) });

const shown = () => screen.queryAllByTestId('text').map((node) => node.textContent);
const rooms = () => sentOf(socket, 'join_dm_conversation', 'leave_dm_conversation');
const open = () => render(<SWRConfig value={{ provider: () => new Map() }}><InboxDMPage /></SWRConfig>, { wrapper: realtimeWrapper(socket) });
const reconnect = async () => { await act(async () => connectSocket(socket)); };
const type = (text: string) => fireEvent.change(screen.getByLabelText('message'), { target: { value: text } });
const held = <T,>() => {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

describe('InboxDMPage — reconnecting on the same socket', () => {
  beforeEach(() => {
    localStorage.clear();
    conversationId = 'conv-1';
    mockUser = { ...mockUser };
    socket = createMockSocket();
    socket.connected = true;
    stored = [message('first', 1)];
    mockFetch.mockReset().mockImplementation(answer);
    mockPost.mockReset().mockResolvedValue({});
  });

  it('joins once, again after every reconnect, and leaves on unmount', async () => {
    const page = open();
    await waitFor(() => expect(shown()).toEqual(['first']));
    mockUser = { ...mockUser };
    page.rerender(<SWRConfig value={{ provider: () => new Map() }}><InboxDMPage /></SWRConfig>);
    expect(rooms()).toEqual([['join_dm_conversation', 'conv-1']]);
    for (let n = 0; n < 2; n += 1) {
      act(() => dropSocket(socket));
      await reconnect();
    }
    page.unmount();
    expect(rooms().map(([event]) => event)).toEqual([
      'join_dm_conversation', 'join_dm_conversation', 'join_dm_conversation', 'leave_dm_conversation',
    ]);
  });

  it('joins once when opened before the first connect', async () => {
    socket.connected = false;
    open();
    await waitFor(() => expect(shown()).toEqual(['first']));
    expect(rooms()).toEqual([]);
    await reconnect();
    expect(rooms()).toEqual([['join_dm_conversation', 'conv-1']]);
  });

  it('moves rooms when another conversation opens', async () => {
    const page = open();
    await waitFor(() => expect(shown()).toEqual(['first']));
    conversationId = 'conv-2';
    page.rerender(<SWRConfig value={{}}><InboxDMPage /></SWRConfig>);
    expect(rooms()).toEqual([['join_dm_conversation', 'conv-1'], ['leave_dm_conversation', 'conv-1'], ['join_dm_conversation', 'conv-2']]);
  });

  it('shows what was sent, edited and deleted while disconnected, and a redelivery once', async () => {
    stored = [message('first', 1), message('gone', 2)];
    open();
    await waitFor(() => expect(shown()).toEqual(['first', 'gone']));
    act(() => dropSocket(socket));
    stored = [message('first', 1, { content: 'first, edited' }), message('missed', 3)];
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(['first, edited', 'missed']));
    act(() => socket._trigger('new_dm_message', message('missed', 3)));
    expect(shown()).toEqual(['first, edited', 'missed']);
  });

  it('drops a message that arrived live and was deleted while disconnected', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['first']));
    act(() => socket._trigger('new_dm_message', message('live', 2)));
    expect(shown()).toEqual(['first', 'live']);
    act(() => dropSocket(socket));
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(['first']));
  });

  it('keeps what is being typed and what is being sent', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['first']));
    const sending = held<unknown>();
    mockPost.mockReturnValueOnce(sending.promise);
    type('on its way');
    await act(async () => fireEvent.click(screen.getByText('send')));
    type('half a sent');
    act(() => dropSocket(socket));
    stored = [...stored, message('missed', 2)];
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(['first', 'missed', 'on its way']));
    expect(screen.getByLabelText('message')).toHaveValue('half a sent');
    await act(async () => sending.resolve({ message: message('mine', 3, { senderId: 'user-me', content: 'on its way' }) }));
    expect(shown()).toEqual(['first', 'missed', 'on its way']);
  });

  it('shows a send once when the server stored it but its answer is still out', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['first']));
    const sending = held<unknown>();
    mockPost.mockReturnValueOnce(sending.promise);
    type('hi');
    await act(async () => fireEvent.click(screen.getByText('send')));
    act(() => dropSocket(socket));
    const mine = message('mine', 2, { senderId: 'user-me', content: 'hi' });
    stored = [...stored, mine];
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(['first', 'hi']));
    await act(async () => sending.resolve({ message: mine }));
    expect(shown()).toEqual(['first', 'hi']);
  });

  it('keeps what happens live while the missed messages are on their way', async () => {
    stored = [message('first', 1), message('second', 2)];
    open();
    await waitFor(() => expect(shown()).toEqual(['first', 'second']));
    act(() => dropSocket(socket));
    const loading = held<Awaited<ReturnType<typeof answer>>>();
    mockFetch.mockReturnValueOnce(loading.promise);
    const before = [...stored, message('missed', 3)];
    await reconnect();
    act(() => {
      socket._trigger('new_dm_message', message('live', 4));
      socket._trigger('message_edited', { messageId: 'missed', content: 'missed, edited', editedAt: '2026-01-01T00:05:00Z' });
      socket._trigger('message_deleted', { messageId: 'second' });
    });
    await act(async () => loading.resolve(ok({ messages: before })));
    expect(shown()).toEqual(['first', 'missed, edited', 'live']);
  });

  it('asks again when the refresh fails', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['first']));
    act(() => dropSocket(socket));
    stored = [...stored, message('missed', 2)];
    mockFetch.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) });
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(['first', 'missed']), { timeout: 3000 });
  });

  it('does not put one conversation’s late answer into another', async () => {
    stored = [message('first', 1), message('other', 1, { conversationId: 'conv-2' })];
    const page = open();
    await waitFor(() => expect(shown()).toEqual(['first']));
    act(() => dropSocket(socket));
    const loading = held<Awaited<ReturnType<typeof answer>>>();
    mockFetch.mockReturnValueOnce(loading.promise);
    await reconnect();
    conversationId = 'conv-2';
    page.rerender(<SWRConfig value={{}}><InboxDMPage /></SWRConfig>);
    await waitFor(() => expect(shown()).toEqual(['other']));
    await act(async () => loading.resolve(ok({ messages: [message('first', 1), message('late', 2)] })));
    expect(shown()).toEqual(['other']);
  });

  it('shows what was sent between its load and the tab’s first connect', async () => {
    socket.connected = false;
    open();
    await waitFor(() => expect(shown()).toEqual(['first']));
    stored = [...stored, message('missed', 2)];
    await reconnect();
    await waitFor(() => expect(shown()).toEqual(['first', 'missed']));
  });

  describe('when its first load fails', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const failing = async (url: string) => (url.includes('/conversations/') ? answer(url) : { ok: false, status: 503, json: async () => ({}) });

    it('opens however long the server was away', async () => {
      mockFetch.mockImplementation(failing);
      open();
      await wait(120_000);
      expect(shown()).toEqual([]);
      mockFetch.mockImplementation(answer);
      await wait(16_000);
      expect(shown()).toEqual(['first']);
    });

    it.each([['the viewer comes back', 'focus'], ['the browser is back online', 'online']])('asks at once when %s', async (_when, event) => {
      mockFetch.mockImplementation(failing);
      open();
      await wait(16_000);
      mockFetch.mockImplementation(answer);
      await act(async () => { window.dispatchEvent(new Event(event)); });
      await wait(0);
      expect(shown()).toEqual(['first']);
    });
  });
});
