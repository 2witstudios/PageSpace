// @vitest-environment jsdom
import '@/test/imago-setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { toast } from 'sonner';
import { useAuthStore } from '@/stores/useAuthStore';
import { createMockSocket } from '@/test/socket-mocks';
import { connectSocket, dropSocket, realtimeWrapper, type MockSocket } from '@/test/realtime-mocks';

// What is shown in a channel is that channel's, and what the server refused is taken back (#3547).

const mockUser = { id: 'me', name: 'Me', image: null };
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: mockUser }) }));
vi.mock('@/hooks/usePermissions', () => ({
  usePermissions: () => ({ permissions: { canEdit: true, canView: true } }),
  getPermissionErrorMessage: () => 'no',
}));
vi.mock('@/hooks/useMobile', () => ({ useMobile: () => false }));
vi.mock('@/stores/useNotificationStore', () => ({ refetchNotificationsIfMarkedRead: () => {} }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

let socket: MockSocket;
vi.mock('@/stores/useSocketStore', () => ({
  useSocketStore: (selector: (state: unknown) => unknown) => selector({ socket, connectionStatus: 'connected', connect: () => {} }),
}));

const { mockFetch, mockPost, mockPatch, mockDel, restored } = vi.hoisted(() => ({
  mockFetch: vi.fn<(url: string) => Promise<Response>>(),
  mockPost: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
  mockPatch: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
  mockDel: vi.fn<(url: string, body?: unknown) => Promise<unknown>>(),
  restored: vi.fn(),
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
vi.mock('@/components/messages/MessageQuoteBlock', () => ({ default: () => null }));
vi.mock('@/components/shared/MessageAttachments', () => ({ MessageAttachments: () => null }));
vi.mock('@/components/shared/MessageReactions', () => ({
  MessageReactions: ({ reactions }: { reactions: { emoji: string }[] }) => <>{reactions.map((r) => r.emoji).join('')}</>,
}));
vi.mock('@/components/shared/MessageHoverToolbar', () => ({
  MessageHoverToolbar: ({ canEdit, onEdit, onDelete, onQuoteReply }: { canEdit: boolean } & Record<'onEdit' | 'onDelete' | 'onQuoteReply', () => void>) => (
    <>
      <button onClick={onQuoteReply}>quote</button>
      {canEdit && <button onClick={onEdit}>edit</button>}
      {canEdit && <button onClick={onDelete}>delete</button>}
    </>
  ),
}));
vi.mock('@/components/shared/PageWebhooksDialog', () => ({ PageWebhooksDialog: () => null }));
const FILE = { id: 'f1', originalName: 'a.png', size: 1, mimeType: 'image/png', contentHash: 'h' };
vi.mock('@/components/shared/MessageInput', () => {
  interface Props {
    value: string;
    onChange: (text: string) => void;
    onSubmit: (sent: { content: string; attachments: unknown[] }) => void;
    quotedPreview: { snippet: string } | null;
  }
  const MessageInput = React.forwardRef<unknown, Props>(({ value, onChange, onSubmit, quotedPreview }, ref) => {
    React.useImperativeHandle(ref, () => ({ focus: () => {}, clear: () => {}, restoreAttachments: restored }));
    return (
      <>
        <input aria-label="composer" value={value} onChange={(e) => onChange(e.target.value)} />
        <output aria-label="quoting">{quotedPreview?.snippet}</output>
        <button onClick={() => onSubmit({ content: value, attachments: [FILE] })}>send</button>
      </>
    );
  });
  MessageInput.displayName = 'MessageInput';
  return { MessageInput };
});

import ChannelView from './ChannelView';

const message = (id: string, pageId: string, minute: number, extra: Record<string, unknown> = {}) => ({
  id, pageId, userId: 'them', content: id, parentId: null, reactions: [], attachments: [],
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), user: { id: 'them', name: 'Sam', image: null }, ...extra,
});
const mine = (id: string, pageId: string, minute: number, extra: Record<string, unknown> = {}) => message(id, pageId, minute, { userId: 'me', ...extra });

let stored: ReturnType<typeof message>[];
const answer = async (url: string) => Response.json({
  messages: stored.filter((m) => url.includes(`/${m.pageId}/`)), hasMore: false, nextCursor: null, lastReadAt: null,
});
const held = <T,>() => {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

const channel = (id: string) => <ChannelView page={{ id, driveId: 'd1', title: id }} />;
const open = (view: React.ReactNode = channel('c1')) => render(view, { wrapper: realtimeWrapper(socket) });
const shown = (within_: HTMLElement = document.body) => within(within_).queryAllByTestId('text').map((node) => node.textContent);
const live = (event: string, data: unknown) => act(() => socket._trigger(event, data));
const composer = () => screen.getByLabelText<HTMLInputElement>('composer');
const type = (text: string) => fireEvent.change(composer(), { target: { value: text } });
const clickIn = async (id: string, button: string) => {
  await act(async () => fireEvent.click(within(document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!).getByText(button)));
};
const editTo = async (id: string, text: string) => {
  await clickIn(id, 'edit');
  const row = document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
  fireEvent.change(row.querySelector('textarea')!, { target: { value: text } });
  await act(async () => fireEvent.click(within(row).getByText('Save')));
};
const send = async (text: string) => {
  type(text);
  await act(async () => fireEvent.click(screen.getByText('send')));
};
const reads = (id: string) => mockPost.mock.calls.filter(([url]) => url === `/api/channels/${id}/read`).length;

beforeEach(() => {
  localStorage.clear();
  useAuthStore.getState().setUser({ id: 'me', name: 'Me', email: null });
  socket = createMockSocket();
  socket.connected = true;
  stored = [message('a1', 'c1', 1), mine('a2', 'c1', 2), message('a3', 'c1', 3), message('b1', 'c2', 1)];
  mockFetch.mockReset().mockImplementation(answer);
  mockPost.mockReset().mockResolvedValue({});
  mockPatch.mockReset().mockResolvedValue({});
  mockDel.mockReset().mockResolvedValue({});
  restored.mockReset();
  vi.mocked(toast.error).mockReset();
});

describe('ChannelView — a live message', () => {
  it('given two channels open at once, should show in its own only', async () => {
    open(<><section aria-label="one">{channel('c1')}</section><section aria-label="two">{channel('c2')}</section></>);
    const [one, two] = [screen.getByRole('region', { name: 'one' }), screen.getByRole('region', { name: 'two' })];
    await waitFor(() => expect([shown(one), shown(two)]).toEqual([['a1', 'a2', 'a3'], ['b1']]));
    live('new_message', message('b2', 'c2', 5));
    live('new_message', message('a4', 'c1', 6));
    expect([shown(one), shown(two)]).toEqual([['a1', 'a2', 'a3', 'a4'], ['b1', 'b2']]);
  });

  it('given it is another channel’s, should not mark this one read', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    vi.useFakeTimers();
    try {
      live('new_message', message('b2', 'c2', 5));
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(reads('c1')).toBe(1);
      live('new_message', message('a4', 'c1', 6));
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(reads('c1')).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ChannelView — moving to another channel', () => {
  it('should not show the last channel’s messages under the new one’s name while it loads', async () => {
    const view = open();
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    const loading = held<Response>();
    mockFetch.mockReturnValueOnce(loading.promise);
    view.rerender(channel('c2'));
    expect(shown()).toEqual([]);
    await act(async () => loading.resolve(await answer('/api/channels/c2/messages')));
    expect(shown()).toEqual(['b1']);
  });

  it('given a send is confirmed late, should leave the open channel alone, also after a refresh', async () => {
    const view = open();
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    const sending = held<unknown>();
    mockPost.mockReturnValueOnce(sending.promise);
    await send('for one');
    view.rerender(channel('c2'));
    await waitFor(() => expect(shown()).toEqual(['b1']));
    act(() => dropSocket(socket));
    const loading = held<Response>();
    mockFetch.mockReturnValueOnce(loading.promise);
    await act(async () => connectSocket(socket));
    const confirmed = mine('a4', 'c1', 4, { content: 'for one' });
    stored = [...stored, confirmed];
    await act(async () => sending.resolve(confirmed));
    expect(shown()).toEqual(['b1']);
    await act(async () => loading.resolve(await answer('/api/channels/c2/messages')));
    expect(shown()).toEqual(['b1']);
    view.rerender(channel('c1'));
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3', 'for one']));
  });

  it('given a send fails late, should put its text in its own channel’s draft and nothing in the open one', async () => {
    const view = open();
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    await clickIn('a1', 'quote');
    const sending = held<unknown>();
    mockPost.mockReturnValueOnce(sending.promise);
    await send('for one');
    view.rerender(channel('c2'));
    await waitFor(() => expect(shown()).toEqual(['b1']));
    type('for two');
    await act(async () => sending.reject(new Error('offline')));
    expect(shown()).toEqual(['b1']);
    expect(composer()).toHaveValue('for two');
    expect(screen.getByLabelText('quoting')).toBeEmptyDOMElement();
    expect(restored).not.toHaveBeenCalled();
    view.rerender(channel('c1'));
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    expect(composer()).toHaveValue('for one');
  });

  it('given a send fails while its channel is open, should put back the text, the files and the quote', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    await clickIn('a1', 'quote');
    const sending = held<unknown>();
    mockPost.mockReturnValueOnce(sending.promise);
    await send('for one');
    expect(shown()).toEqual(['a1', 'a2', 'a3', 'for one']);
    await act(async () => sending.reject(new Error('offline')));
    expect(shown()).toEqual(['a1', 'a2', 'a3']);
    expect(composer()).toHaveValue('for one');
    expect(screen.getByLabelText('quoting')).toHaveTextContent('a1');
    expect(restored).toHaveBeenCalledWith([FILE]);
  });
});

describe('ChannelView — an edit or a deletion the server refuses', () => {
  const begin = async (request: typeof mockPatch, change: () => Promise<void>) => {
    open();
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    const asking = held<unknown>();
    request.mockReturnValueOnce(asking.promise);
    await change();
    return { refuse: (error: Error = new Error('busy')) => act(async () => asking.reject(error)) };
  };

  it('should put the old text back, without the edited mark', async () => {
    const { refuse } = await begin(mockPatch, () => editTo('a2', 'changed'));
    expect(shown()).toEqual(['a1', 'changed', 'a3']);
    live('reaction_added', { messageId: 'a2', reaction: { id: 'r1', emoji: '👍', userId: 'them', user: { id: 'them', name: 'Sam' } } });
    await refuse();
    expect(shown()).toEqual(['a1', 'a2', 'a3']);
    expect(screen.queryByText('(edited)')).toBeNull();
    expect(document.body).toHaveTextContent('👍');
    expect(toast.error).toHaveBeenCalledWith('Failed to edit message');
  });

  it('given a newer edit arrived meanwhile, should leave that', async () => {
    const { refuse } = await begin(mockPatch, () => editTo('a2', 'changed'));
    live('message_edited', { messageId: 'a2', content: 'from my phone', editedAt: '2026-01-01T01:00:00Z' });
    await refuse();
    expect(shown()).toEqual(['a1', 'from my phone', 'a3']);
  });

  it('given a refresh brought a newer text under the edit, should show that text', async () => {
    const { refuse } = await begin(mockPatch, () => editTo('a2', 'changed'));
    act(() => dropSocket(socket));
    stored = stored.map((m) => (m.id === 'a2' ? { ...m, content: 'from my phone' } : m));
    await act(async () => connectSocket(socket));
    expect(shown()).toEqual(['a1', 'changed', 'a3']);
    await refuse();
    expect(shown()).toEqual(['a1', 'from my phone', 'a3']);
  });

  it('should bring the message back in its place, with an edit that arrived meanwhile', async () => {
    const { refuse } = await begin(mockDel, () => clickIn('a2', 'delete'));
    expect(shown()).toEqual(['a1', 'a3']);
    live('message_edited', { messageId: 'a2', content: 'from my phone', editedAt: '2026-01-01T01:00:00Z' });
    await refuse();
    expect(shown()).toEqual(['a1', 'from my phone', 'a3']);
    expect(toast.error).toHaveBeenCalledWith('Failed to delete message');
  });

  it('given the message was deleted elsewhere meanwhile, should not bring it back', async () => {
    const { refuse } = await begin(mockDel, () => clickIn('a2', 'delete'));
    live('message_deleted', { messageId: 'a2' });
    await refuse();
    expect(shown()).toEqual(['a1', 'a3']);
  });

  it('given the server says the message is gone, should not bring it back', async () => {
    const { refuse } = await begin(mockDel, () => clickIn('a2', 'delete'));
    await refuse(Object.assign(new Error('Message not found'), { status: 404 }));
    expect(shown()).toEqual(['a1', 'a3']);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('given the server agrees, should not bring it back either', async () => {
    open();
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    await clickIn('a2', 'delete');
    expect(shown()).toEqual(['a1', 'a3']);
  });
});

it('given a message was missed in the millisecond of the last one seen, should show it after a reconnect', async () => {
  const at = (id: string) => message(id, 'c1', 10);
  stored = [at('seen')];
  open();
  await waitFor(() => expect(shown()).toEqual(['seen']));
  act(() => dropSocket(socket));
  mockFetch
    .mockResolvedValueOnce(Response.json({ messages: [at('missed 2'), message('later', 'c1', 11)], nextCursor: 'older', lastReadAt: null }))
    .mockResolvedValueOnce(Response.json({ messages: [message('before', 'c1', 9), at('seen'), at('missed 1')], nextCursor: null, lastReadAt: null }));
  await act(async () => connectSocket(socket));
  await waitFor(() => expect(shown()).toEqual(['before', 'seen', 'missed 1', 'missed 2', 'later']));
});
