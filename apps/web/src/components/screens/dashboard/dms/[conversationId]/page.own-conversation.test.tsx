// @vitest-environment jsdom
import '@/test/imago-setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { SWRConfig } from 'swr';
import { useAuthStore } from '@/stores/useAuthStore';
import { createMockSocket } from '@/test/socket-mocks';
import { realtimeWrapper, type MockSocket } from '@/test/realtime-mocks';

// What is shown in a conversation is that conversation's, and what the server refused is taken back (#3547).

let conversationId = 'conv-1';
vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ conversationId }),
}));

const mockUser = { id: 'user-me', name: 'Me', email: 'me@x.test', image: null };
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: mockUser }) }));

let socket: MockSocket;
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => socket }));

const { mockFetch, mockPost, mockPatch, mockDel } = vi.hoisted(() => ({
  mockFetch: vi.fn<(url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>>(),
  mockPost: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
  mockPatch: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
  mockDel: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
}));
vi.mock('@/lib/auth/auth-fetch', () => ({
  post: mockPost,
  patch: mockPatch,
  del: mockDel,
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

vi.mock('@/components/shared/MessageHoverToolbar', () => ({
  MessageHoverToolbar: ({ canEdit, onEdit, onDelete }: { canEdit: boolean; onEdit: () => void; onDelete: () => void }) =>
    canEdit ? <><button onClick={onEdit}>edit</button><button onClick={onDelete}>delete</button></> : null,
}));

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
const type = (text: string) => fireEvent.change(screen.getByLabelText('message'), { target: { value: text } });
const held = <T,>() => {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

const cache = new Map();
const page = () => <SWRConfig value={{ provider: () => cache }}><InboxDMPage /></SWRConfig>;
const open = () => render(page(), { wrapper: realtimeWrapper(socket) });
const live = (event: string, data: unknown) => act(() => socket._trigger(event, data));
const row = () => within(document.querySelector<HTMLElement>('[data-message-id="mine"]')!);
const editTo = async (text: string) => {
  fireEvent.click(row().getByText('edit'));
  fireEvent.change(row().getByRole('textbox'), { target: { value: text } });
  await act(async () => fireEvent.click(row().getByText('Save')));
};

beforeEach(() => {
  localStorage.clear();
  cache.clear();
  useAuthStore.getState().setUser({ id: 'user-me', name: 'Me', email: null });
  conversationId = 'conv-1';
  socket = createMockSocket();
  socket.connected = true;
  stored = [message('first', 1), message('mine', 2, { senderId: 'user-me' }), message('last', 3), message('other', 1, { conversationId: 'conv-2' })];
  mockFetch.mockReset().mockImplementation(answer);
  mockPost.mockReset().mockResolvedValue({});
  mockPatch.mockReset().mockResolvedValue({});
  mockDel.mockReset().mockResolvedValue({});
});

describe('InboxDMPage — moving to another conversation', () => {
  const sendThenMove = async () => {
    const view = open();
    await waitFor(() => expect(shown()).toEqual(['first', 'mine', 'last']));
    const sending = held<unknown>();
    mockPost.mockReturnValueOnce(sending.promise);
    type('for one');
    await act(async () => fireEvent.click(screen.getByText('send')));
    conversationId = 'conv-2';
    view.rerender(page());
    await waitFor(() => expect(shown()).toEqual(['other']));
    return { view, sending };
  };

  it('should not show the last one’s messages under the new name while its own load', async () => {
    const view = open();
    await waitFor(() => expect(shown()).toEqual(['first', 'mine', 'last']));
    const loading = held<Awaited<ReturnType<typeof answer>>>();
    mockFetch.mockImplementation((url) => (url.endsWith('/api/messages/conv-2') ? loading.promise : answer(url)));
    conversationId = 'conv-2';
    view.rerender(page());
    await waitFor(() => expect(screen.getByLabelText('message')).toBeInTheDocument());
    expect(shown()).toEqual([]);
    await act(async () => loading.resolve(await answer('/api/messages/conv-2')));
    expect(shown()).toEqual(['other']);
  });

  it('given a send is confirmed late, should leave the open conversation alone', async () => {
    const { sending } = await sendThenMove();
    await act(async () => sending.resolve({ message: message('sent', 4, { senderId: 'user-me', content: 'for one' }) }));
    expect(shown()).toEqual(['other']);
  });

  it('given a send fails late, should put its text in its own conversation’s draft', async () => {
    const { view, sending } = await sendThenMove();
    type('for two');
    await act(async () => sending.reject(new Error('offline')));
    expect(shown()).toEqual(['other']);
    expect(screen.getByLabelText('message')).toHaveValue('for two');
    conversationId = 'conv-1';
    view.rerender(page());
    await waitFor(() => expect(screen.getByLabelText('message')).toHaveValue('for one'));
  });

  it('should not show a live message of another conversation', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['first', 'mine', 'last']));
    live('new_dm_message', message('stray', 4, { conversationId: 'conv-2' }));
    expect(shown()).toEqual(['first', 'mine', 'last']);
  });
});

describe('InboxDMPage — an edit or a deletion the server refuses', () => {
  const begin = async (request: typeof mockPatch, change: () => Promise<unknown>) => {
    open();
    await waitFor(() => expect(shown()).toEqual(['first', 'mine', 'last']));
    const asking = held<unknown>();
    request.mockReturnValueOnce(asking.promise);
    await change();
    return (error: Error = new Error('busy')) => act(async () => asking.reject(error));
  };
  const remove = () => act(async () => fireEvent.click(row().getByText('delete')));

  it('should put the old text back', async () => {
    const refuse = await begin(mockPatch, () => editTo('changed'));
    expect(shown()).toEqual(['first', 'changed', 'last']);
    await refuse();
    expect(shown()).toEqual(['first', 'mine', 'last']);
    expect(screen.queryByText('(edited)')).toBeNull();
  });

  it('given a newer edit arrived meanwhile, should leave that', async () => {
    const refuse = await begin(mockPatch, () => editTo('changed'));
    live('message_edited', { messageId: 'mine', content: 'from my phone', editedAt: '2026-01-01T01:00:00Z' });
    await refuse();
    expect(shown()).toEqual(['first', 'from my phone', 'last']);
  });

  it('should bring the message back in its place', async () => {
    const refuse = await begin(mockDel, remove);
    expect(shown()).toEqual(['first', 'last']);
    await refuse();
    expect(shown()).toEqual(['first', 'mine', 'last']);
  });

  it('given the message is gone by then, should not bring it back', async () => {
    const refuse = await begin(mockDel, remove);
    await refuse(Object.assign(new Error('Message not found'), { status: 404 }));
    expect(shown()).toEqual(['first', 'last']);
  });
});
