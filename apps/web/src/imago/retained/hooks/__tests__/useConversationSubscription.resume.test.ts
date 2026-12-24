// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { act, renderHook } from '@testing-library/react';
import type { UIMessage } from 'ai';
import type { Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Back from the background on a connection that never dropped. The stores, loaders, version check
 * and stream registry are real; only the network, the socket and the sign-in are not.
 */
const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));
vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => ({ isAuthenticated: false, user: null }) }));
vi.mock('@/lib/ai/core/stream-join-client', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  consumeStreamJoin: vi.fn(() => new Promise(() => {})),
}));

import { loadAgentConversationMessages } from '@/imago/retained/hooks/conversationMessagesLoaders';
import { useAgentChannelMultiplayer } from '@/imago/retained/hooks/useAgentChannelMultiplayer';
import { RESUME_SETTLE_MS, useConversationSubscription } from '@/imago/retained/hooks/useConversationSubscription';
import { resetConversationWatches } from '@/imago/retained/lib/realtime/conversation-rev-sync';
import { useConversationMessagesStore } from '@/imago/retained/stores/useConversationMessagesStore';
import { useSocketStore } from '@/imago/retained/stores/useSocketStore';
import { openStreamSession, resetStreamSessionRegistry } from '@/lib/ai/streams/streamSessionRegistry';
import { useEditingStore } from '@/stores/useEditingStore';

const CONV = 'conv-1';
const AGENT = { id: 'agent-1' };
const GLOBAL_CHANNEL = 'user:u1:global';
const text = (id: string, role: UIMessage['role'] = 'user'): UIMessage => ({ id, role, parts: [{ type: 'text', text: id }] });

const server = { rev: 1, messages: [text('m1')], live: [] as string[] };
const calls = (part: string) => fetchWithAuth.mock.calls.filter(([url]) => String(url).includes(part)).length;
const entry = () => useConversationMessagesStore.getState().getEntry(CONV);
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(RESUME_SETTLE_MS + 500); });
const connection = (connectionStatus: 'connected' | 'disconnected') =>
  act(async () => { useSocketStore.setState({ connectionStatus }); await vi.advanceTimersByTimeAsync(0); });
const visibility = (state: DocumentVisibilityState) => act(async () => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(0);
});
const comeBackAfter = async (ms: number) => {
  await visibility('hidden');
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await visibility('visible');
};
const openReply = (channelId: string, conversationId = CONV) => act(async () => {
  openStreamSession({
    messageId: 'live-1', conversationId, channelId, isOwn: true,
    triggeredBy: { userId: 'u1', displayName: 'Ada' }, startedAt: new Date().toISOString(),
  });
});

const loadAgent = (id: string) => loadAgentConversationMessages(AGENT.id, id);
const CHATS = [
  ['the assistant', GLOBAL_CHANNEL, () => useConversationSubscription(CONV, { channelId: GLOBAL_CHANNEL, agentPageId: null })],
  ['an agent', AGENT.id, () => useAgentChannelMultiplayer({ selectedAgent: AGENT, agentConversationId: CONV, loadConversation: loadAgent })],
] as const;

describe.each(CHATS)('coming back to a chat with %s', (_name, channelId, useChat) => {
  let chat: { unmount: () => void };
  beforeEach(async () => {
    vi.useFakeTimers();
    Object.assign(server, { rev: 1, messages: [text('m1')], live: [] });
    fetchWithAuth.mockReset().mockImplementation(async (url: string) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const body = url.includes('/revs') ? { revs: { [CONV]: server.rev } }
        : url.includes('/active-streams') ? { streams: server.live.map((messageId) => ({ messageId, conversationId: CONV, parts: [], triggeredBy: { userId: 'u1', displayName: 'Ada' } })) }
          : { messages: server.messages, rev: server.rev, pagination: { hasMore: false, nextCursor: null } };
      return { ok: true, status: 200, json: async () => structuredClone(body) };
    });
    resetConversationWatches();
    resetStreamSessionRegistry();
    useConversationMessagesStore.setState({ byConversationId: {} });
    useEditingStore.getState().clearAllSessions();
    const socket = { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: true } as unknown as Socket;
    useSocketStore.setState({ socket, connectionStatus: 'connected' });
    chat = renderHook(() => useChat());
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(entry().messages.map(({ id }) => id)).toEqual(['m1']);
    fetchWithAuth.mockClear();
  });
  afterEach(() => {
    resetStreamSessionRegistry();
    vi.useRealTimers();
  });

  it('shows what arrived while away, without the loading state', async () => {
    const statuses = new Set<string>();
    const stop = useConversationMessagesStore.subscribe(() => statuses.add(entry().loadStatus));
    Object.assign(server, { rev: 2, messages: [text('m1'), text('m2', 'assistant')] });
    await comeBackAfter(6000);
    await settle();
    stop();
    expect(entry().messages.map(({ id }) => id)).toEqual(['m1', 'm2']);
    expect([...statuses]).toEqual(['loaded']);
    expect([calls('/revs'), calls('/messages')]).toEqual([1, 1]);
  });

  it('changes nothing on screen when nothing new came', async () => {
    const before = useConversationMessagesStore.getState().byConversationId;
    await comeBackAfter(6000);
    await settle();
    expect(useConversationMessagesStore.getState().byConversationId).toBe(before);
    expect([calls('/revs'), calls('/messages')]).toEqual([1, 0]);
  });

  it('does nothing after less than five seconds', async () => {
    server.rev = 2;
    await comeBackAfter(4000);
    await settle();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('does nothing while the person is editing, also when they start just after coming back', async () => {
    server.rev = 2;
    useEditingStore.getState().startEditing('doc-1', 'document');
    await comeBackAfter(6000);
    await settle();
    expect(fetchWithAuth).not.toHaveBeenCalled();

    useEditingStore.getState().endEditing('doc-1');
    await comeBackAfter(6000);
    useEditingStore.getState().startEditing('doc-1', 'document');
    await settle();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('loads no messages while a reply is arriving in the chat, and keeps that reply', async () => {
    await openReply(channelId);
    Object.assign(server, { rev: 2, live: ['live-1'] });
    const before = useConversationMessagesStore.getState().byConversationId;
    await comeBackAfter(6000);
    await settle();
    expect(calls('/messages')).toBe(0);
    expect(useConversationMessagesStore.getState().byConversationId).toBe(before);
  });

  it('shows the finished reply when it ended while away and nobody said so', async () => {
    await openReply(channelId);
    Object.assign(server, { rev: 2, messages: [text('m1'), text('live-1', 'assistant')] });
    await comeBackAfter(6000);
    await settle();
    expect(entry().messages.map(({ id }) => id)).toEqual(['m1', 'live-1']);
  });

  it.each([
    ['just before the app is back', async () => { await connection('disconnected'); await connection('connected'); await visibility('visible'); }],
    ['just after the app is back', async () => { await visibility('visible'); await connection('disconnected'); await connection('connected'); }],
  ])('loads no more than a reconnect alone does, when it reconnects %s', async (_when, reconnectAndReturn) => {
    server.rev = 2;
    await connection('disconnected');
    await connection('connected');
    await settle();
    const alone = [calls('/revs'), calls('/messages'), calls('/active-streams')];
    expect(alone[1]).toBeGreaterThan(0);

    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    fetchWithAuth.mockClear();
    server.rev = 3;
    await visibility('hidden');
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    await reconnectAndReturn();
    await settle();
    expect([calls('/revs'), calls('/messages'), calls('/active-streams')]).toEqual(alone);
  });

  it('asks once for every open chat', async () => {
    renderHook(() => useConversationSubscription('conv-2', { channelId: GLOBAL_CHANNEL, agentPageId: null }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    fetchWithAuth.mockClear();
    await comeBackAfter(6000);
    await settle();
    expect(calls('/revs')).toBe(1);
  });

  it.each([['a minute', 60_000], ['a second', 1000]])('still catches up when they leave again during the wait, for %s', async (_time, away) => {
    Object.assign(server, { rev: 2, messages: [text('m1'), text('m2', 'assistant')] });
    await comeBackAfter(6000);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    await comeBackAfter(away);
    // A full wait of its own, not what was left of the first.
    await act(async () => { await vi.advanceTimersByTimeAsync(RESUME_SETTLE_MS - 50); });
    expect(fetchWithAuth).not.toHaveBeenCalled();
    await settle();
    expect(entry().messages.map(({ id }) => id)).toEqual(['m1', 'm2']);
    expect([calls('/revs'), calls('/messages')]).toEqual([1, 1]);
  });

  it('asks nothing when the chat closes during the wait', async () => {
    server.rev = 2;
    await comeBackAfter(6000);
    chat.unmount();
    await settle();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('leaves it to the reconnect when the connection is still down', async () => {
    server.rev = 2;
    await connection('disconnected');
    await comeBackAfter(6000);
    await settle();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});

describe('coming back with the assistant open', () => {
  const revs: Record<string, number> = {};
  const live: { messageId: string; conversationId: string }[] = [];
  const loadsOf = (id: string) => fetchWithAuth.mock.calls.filter(([url]) => String(url).includes(`/${id}/messages`)).length;
  const open = (id: string) => renderHook(
    ({ conversationId }) => useConversationSubscription(conversationId, { channelId: GLOBAL_CHANNEL, agentPageId: null }),
    { initialProps: { conversationId: id } },
  );

  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(revs, { [CONV]: 1, 'conv-2': 1 });
    live.length = 0;
    fetchWithAuth.mockReset().mockImplementation(async (url: string) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const id = url.includes('conv-2') ? 'conv-2' : CONV;
      const body = url.includes('/revs') ? { revs: { ...revs } }
        : url.includes('/active-streams') ? { streams: live.map((stream) => ({ ...stream, parts: [], triggeredBy: { userId: 'u1', displayName: 'Ada' } })) }
          : { messages: [text(`${id}-m${revs[id]}`)], rev: revs[id], pagination: { hasMore: false, nextCursor: null } };
      return { ok: true, status: 200, json: async () => structuredClone(body) };
    });
    resetConversationWatches();
    resetStreamSessionRegistry();
    useConversationMessagesStore.setState({ byConversationId: {} });
    useEditingStore.getState().clearAllSessions();
    const socket = { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: true } as unknown as Socket;
    useSocketStore.setState({ socket, connectionStatus: 'connected' });
  });
  afterEach(() => {
    resetStreamSessionRegistry();
    vi.useRealTimers();
  });

  it('loads only the chat that is behind, not the one with a reply arriving', async () => {
    open(CONV);
    open('conv-2');
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    await openReply(GLOBAL_CHANNEL);
    live.push({ messageId: 'live-1', conversationId: CONV });
    Object.assign(revs, { [CONV]: 2, 'conv-2': 2 });
    fetchWithAuth.mockClear();
    await comeBackAfter(6000);
    await settle();
    expect([loadsOf(CONV), loadsOf('conv-2')]).toEqual([0, 1]);
  });

  it('catches up the chat switched to during the wait, not the one left', async () => {
    const chat = open(CONV);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    await comeBackAfter(6000);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    chat.rerender({ conversationId: 'conv-2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    revs[CONV] = 2;
    revs['conv-2'] = 2;
    fetchWithAuth.mockClear();
    await settle();
    expect(loadsOf(CONV)).toBe(0);
    expect(useConversationMessagesStore.getState().getEntry('conv-2').messages.map(({ id }) => id)).toEqual(['conv-2-m2']);
  });
});
