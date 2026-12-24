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
    renderHook(() => useChat());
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

  it('leaves it to the reconnect when the connection is still down', async () => {
    server.rev = 2;
    await connection('disconnected');
    await comeBackAfter(6000);
    await settle();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});
