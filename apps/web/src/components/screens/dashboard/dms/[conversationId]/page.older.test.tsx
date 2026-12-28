// @vitest-environment jsdom
import '@/test/imago-setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { SWRConfig } from 'swr';
import { createMockSocket } from '@/test/socket-mocks';
import { connectSocket, dropSocket, realtimeWrapper, type MockSocket } from '@/test/realtime-mocks';

// A DM can be read back to its first message (#3555), over a server paged as the messages route pages it.

vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ conversationId: 'conv-1' }),
}));
const mockUser = { id: 'me', name: 'Me', email: 'me@x.test', image: null };
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: mockUser }) }));
let socket: MockSocket;
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => socket }));

const { mockFetch, mockPost, mockPatch, mockDel, refetchNotifications } = vi.hoisted(() => ({
  mockFetch: vi.fn<(url: string) => Promise<Response>>(),
  mockPost: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
  mockPatch: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
  mockDel: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
  refetchNotifications: vi.fn(),
}));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: mockFetch, post: mockPost, patch: mockPatch, del: mockDel }));
vi.mock('@/stores/useNotificationStore', () => ({ refetchNotificationsIfMarkedRead: refetchNotifications }));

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
vi.mock('@/components/shared/MessageInput', () => ({ MessageInput: () => null }));
vi.mock('@/components/shared/MessageReactions', () => ({
  MessageReactions: ({ reactions }: { reactions: { emoji: string }[] }) => <i>{reactions.map((r) => r.emoji).join('')}</i>,
}));
vi.mock('@/components/shared/MessageHoverToolbar', () => ({
  MessageHoverToolbar: ({ canEdit, onEdit, onDelete, onAddReaction }: { canEdit: boolean; onEdit: () => void; onDelete: () => void; onAddReaction: (emoji: string) => void }) => (
    <>
      <button onClick={() => onAddReaction('👍')}>react</button>
      {canEdit && <button onClick={onEdit}>edit</button>}
      {canEdit && <button onClick={onDelete}>delete</button>}
    </>
  ),
}));

import InboxDMPage from './page';

const message = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `m${n}`, conversationId: 'conv-1', senderId: 'them', content: `m${n}`, isRead: true, readAt: null, isEdited: false, editedAt: null,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(), parentId: null, reactions: [], ...extra,
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => message(from + i));
const names = (from: number, to: number) => range(from, to).map((m) => m.id);

let stored: ReturnType<typeof message>[];
const pageOf = (url: string) => {
  const before = new URL(url, 'http://x.test').searchParams.get('cursor')?.split('|')[0];
  const all = stored.filter((m) => !before || m.createdAt < before);
  const messages = all.slice(-50);
  const hasMore = all.length > 50;
  return { messages, hasMore, nextCursor: hasMore ? `${messages[0].createdAt}|${messages[0].id}` : null, notificationsMarkedRead: before ? 0 : 1 };
};
const answer = async (url: string) => Response.json(url.includes('/conversations/')
  ? { conversation: { id: 'conv-1', participant1Id: 'me', participant2Id: 'them', otherUser: { id: 'them', name: 'Bob', email: 'b@x.test', image: null, username: 'bob', displayName: 'Bob', avatarUrl: null } } }
  : pageOf(url));

const shown = () => screen.queryAllByTestId('text').map((node) => node.textContent);
const row = (id: string) => within(document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!);
const open = () => render(<SWRConfig value={{ provider: () => new Map() }}><InboxDMPage /></SWRConfig>, { wrapper: realtimeWrapper(socket) });
const live = (event: string, data: unknown) => act(() => socket._trigger(event, data));
const loadOlder = async () => { await act(async () => fireEvent.click(screen.getByText('Load older messages'))); };
const held = <T,>() => {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const opened = async (from: number, to: number) => {
  stored = range(from, to);
  open();
  await waitFor(() => expect(shown()).toEqual(names(to - 49, to)));
};

beforeEach(() => {
  localStorage.clear();
  socket = createMockSocket();
  socket.connected = true;
  mockFetch.mockReset().mockImplementation(answer);
  mockPost.mockReset().mockResolvedValue({});
  mockPatch.mockReset().mockResolvedValue({});
  mockDel.mockReset().mockResolvedValue({});
  refetchNotifications.mockReset();
});

describe('InboxDMPage — older messages', () => {
  it('loads them a page at a time, to the first', async () => {
    await opened(1, 120);
    await loadOlder();
    expect(shown()).toEqual(names(21, 120));
    await loadOlder();
    expect(shown()).toEqual(names(1, 120));
    expect(screen.queryByText('Load older messages')).toBeNull();
  });

  it('offers none when all of it is on screen', async () => {
    stored = range(1, 3);
    open();
    await waitFor(() => expect(shown()).toEqual(names(1, 3)));
    expect(screen.queryByText('Load older messages')).toBeNull();
  });

  it('can be asked for again when they could not be loaded', async () => {
    await opened(1, 60);
    mockFetch.mockRejectedValueOnce(new Error('offline'));
    await loadOlder();
    expect(shown()).toEqual(names(11, 60));
    await loadOlder();
    expect(shown()).toEqual(names(1, 60));
  });

  it('keeps what happens live while they are on their way', async () => {
    await opened(1, 60);
    const loading = held<Response>();
    mockFetch.mockReturnValueOnce(loading.promise);
    await loadOlder();
    const before = range(1, 10);
    live('new_dm_message', message(61));
    live('message_edited', { messageId: 'm2', content: 'm2, edited', editedAt: '2026-01-01T03:00:00Z' });
    live('message_deleted', { messageId: 'm3' });
    live('reaction_added', { messageId: 'm4', reaction: { id: 'r', emoji: '🎉', userId: 'them' } });
    await act(async () => loading.resolve(Response.json({ messages: before, hasMore: false, nextCursor: null })));
    expect(shown()).toEqual(['m1', 'm2, edited', ...names(4, 61)]);
    expect(row('m4').getByText('🎉')).toBeInTheDocument();
  });

  it('stay after a reconnect, which shows what was missed', async () => {
    await opened(1, 60);
    await loadOlder();
    act(() => dropSocket(socket));
    stored = range(1, 63);
    await act(async () => connectSocket(socket));
    await waitFor(() => expect(shown()).toEqual(names(1, 63)));
  });

  it('keep an edit and a deletion the server has not answered, through a reconnect', async () => {
    stored = range(1, 60).map((m) => (m.id === 'm2' || m.id === 'm3' ? { ...m, senderId: 'me' } : m));
    open();
    await waitFor(() => expect(shown()).toEqual(names(11, 60)));
    await loadOlder();
    const [editing, deleting] = [held<unknown>(), held<unknown>()];
    mockPatch.mockReturnValueOnce(editing.promise);
    mockDel.mockReturnValueOnce(deleting.promise);
    fireEvent.click(row('m2').getByText('edit'));
    fireEvent.change(row('m2').getByRole('textbox'), { target: { value: 'changed' } });
    await act(async () => fireEvent.click(row('m2').getByText('Save')));
    await act(async () => fireEvent.click(row('m3').getByText('delete')));
    act(() => dropSocket(socket));
    await act(async () => connectSocket(socket));
    expect(shown()).toEqual(['m1', 'changed', ...names(4, 60)]);
    await act(async () => { editing.reject(new Error('busy')); deleting.reject(new Error('busy')); });
    expect(shown()).toEqual(names(1, 60));
  });

  it('keep the "new" divider where it was, and say nothing about notifications', async () => {
    stored = range(1, 60).map((m, i) => (i >= 58 ? { ...m, isRead: false } : m));
    open();
    await waitFor(() => expect(shown()).toEqual(names(11, 60)));
    const asked = refetchNotifications.mock.calls.length;
    await loadOlder();
    expect(screen.getByRole('separator', { name: 'New messages' })).toHaveTextContent('2 new');
    expect(refetchNotifications.mock.calls.length).toBe(asked);
  });
});

describe('InboxDMPage — coming back to the window', () => {
  it('shows what changed meanwhile, such as that a message was read, and keeps older pages', async () => {
    stored = [...range(1, 59), message(60, { senderId: 'me', isRead: false })];
    open();
    await waitFor(() => expect(shown()).toEqual(names(11, 60)));
    await loadOlder();
    expect(screen.queryByText('Read')).toBeNull();
    stored = [...range(1, 59), message(60, { senderId: 'me', isRead: true })];
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    now.mockRestore();
    await waitFor(() => expect(screen.getByText('Read')).toBeInTheDocument());
    expect(shown()).toEqual(names(1, 60));
  });
});
