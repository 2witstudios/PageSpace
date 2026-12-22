// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { join, opened, fetchWithAuth, readReply, activeStreams } = vi.hoisted(() => ({
  join: vi.fn(), opened: vi.fn(), fetchWithAuth: vi.fn(), readReply: vi.fn(), activeStreams: vi.fn(),
}));
vi.mock('@/imago/retained/lib/ai/core/stream-join-client', async (original) => ({
  ...await original<typeof import('@/imago/retained/lib/ai/core/stream-join-client')>(),
  consumeStreamJoin: join,
}));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth }));
vi.mock('@/imago/retained/hooks/conversationMessagesActions', () => ({
  conversationMessagesActions: { beginServerSnapshot: vi.fn(), applyServerSnapshot: vi.fn() },
}));
vi.mock('@/imago/retained/stores/agent-workspace/useAgentWorkspaceStore', () => ({ useAgentWorkspaceStore: {} }));
vi.mock('@/imago/ui/store/transactions', () => ({ dispatch: opened, transactions: { openBackgroundTab: 'openBackgroundTab' } }));

import { StreamJoinError } from '@/imago/retained/lib/ai/core/stream-join-client';
import { STREAM_JOIN_POLL_INTERVAL_MS } from '@/imago/retained/lib/ai/core/stream-join-poll-fallback';
import { createPresentationDelivery } from '@/imago/retained/lib/ai/shared/presentation-actions';
import { completeStreamSession, onStreamSessionEnd, openStreamSession, resetStreamSessionRegistry } from '@/imago/retained/lib/ai/streams/streamSessionRegistry';

const action = {
  type: 'tool-open_page_in_tab',
  toolCallId: 'present-once',
  state: 'output-available',
  output: { presentation: 'tab', pageId: 'page' },
};

function startSend(agentId: string | null = null) {
  const stream = {
    messageId: 'reply',
    conversationId: 'conversation',
    channelId: agentId ?? 'global',
    isOwn: true,
    startedAt: new Date().toISOString(),
    triggeredBy: { userId: 'viewer', displayName: 'Viewer' },
  };
  openStreamSession({ ...stream, presentation: createPresentationDelivery({ ...stream, agentId }) });
  return stream;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  join.mockRejectedValue(new StreamJoinError('unavailable', 503));
  activeStreams.mockImplementation(() => Response.json({ streams: [] }));
  readReply.mockImplementation(() => Response.json({
    messages: [{ id: 'reply', role: 'assistant', status: 'streaming', parts: [action] }],
    rev: 1,
  }));
  fetchWithAuth.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/ai/chat/active-streams?')) return activeStreams();
    if (path.startsWith('/api/ai/global/conversation/messages?')) return readReply();
    if (path.startsWith('/api/ai/page-agents/agent/conversations/conversation/messages?')) return readReply();
    if (path === '/api/pages/page/preview') return Response.json({ id: 'page', driveId: 'destination' });
    throw new Error(`Unexpected request ${path}`);
  });
});

afterEach(() => {
  resetStreamSessionRegistry();
  vi.useRealTimers();
});

it('recovers the exact settled reply once after a 503 and a temporarily missing active row', async () => {
  const ended = vi.fn();
  onStreamSessionEnd(ended);
  const stream = startSend();
  await vi.advanceTimersByTimeAsync(0);
  expect(readReply).toHaveBeenCalledOnce();
  expect(ended).not.toHaveBeenCalled();
  expect(opened).not.toHaveBeenCalled();

  readReply.mockImplementation(() => Response.json({
    messages: [{ id: 'reply', role: 'assistant', status: 'completed', parts: [action] }],
    rev: 2,
  }));
  await vi.advanceTimersByTimeAsync(STREAM_JOIN_POLL_INTERVAL_MS);
  expect(readReply).toHaveBeenCalledTimes(2);
  expect(ended).toHaveBeenCalledOnce();
  expect(opened).toHaveBeenCalledWith('openBackgroundTab', { path: '/destination/files/page', id: expect.any(String) });
  completeStreamSession(stream);
  await vi.advanceTimersByTimeAsync(STREAM_JOIN_POLL_INTERVAL_MS);
  expect(readReply).toHaveBeenCalledTimes(2);
  expect(opened).toHaveBeenCalledOnce();
});

it('ends a sender when a fallback poll is denied, without recovering or delivering after denial', async () => {
  const ended = vi.fn();
  onStreamSessionEnd(ended);
  const stream = startSend();
  await vi.advanceTimersByTimeAsync(0);
  expect(readReply).toHaveBeenCalledOnce();
  expect(ended).not.toHaveBeenCalled();

  activeStreams.mockImplementation(() => new Response(null, { status: 403 }));
  await vi.advanceTimersByTimeAsync(STREAM_JOIN_POLL_INTERVAL_MS);
  expect(ended).toHaveBeenCalledOnce();
  completeStreamSession(stream);
  await vi.advanceTimersByTimeAsync(STREAM_JOIN_POLL_INTERVAL_MS);
  expect(activeStreams).toHaveBeenCalledTimes(2);
  expect(readReply).toHaveBeenCalledOnce();
  expect(opened).not.toHaveBeenCalled();
});

it('delivers a polled action once when the same output is in the settled reply', async () => {
  activeStreams.mockImplementation(() => Response.json({ streams: [{ messageId: 'reply', parts: [action] }] }));
  const ended = vi.fn();
  onStreamSessionEnd(ended);
  startSend();
  await vi.advanceTimersByTimeAsync(0);
  expect(opened).toHaveBeenCalledOnce();
  expect(readReply).not.toHaveBeenCalled();

  activeStreams.mockImplementation(() => Response.json({ streams: [] }));
  readReply.mockImplementation(() => Response.json({
    messages: [{ id: 'reply', role: 'assistant', status: 'completed', parts: [action] }],
    rev: 2,
  }));
  await vi.advanceTimersByTimeAsync(STREAM_JOIN_POLL_INTERVAL_MS);
  expect(ended).toHaveBeenCalledOnce();
  expect(readReply).toHaveBeenCalledOnce();
  expect(opened).toHaveBeenCalledOnce();
});

it('does not poll or recover presentation after direct join authorization is denied', async () => {
  join.mockRejectedValue(new StreamJoinError('forbidden', 403));
  const ended = vi.fn();
  onStreamSessionEnd(ended);
  const stream = startSend();
  await vi.advanceTimersByTimeAsync(0);
  expect(ended).toHaveBeenCalledOnce();
  completeStreamSession(stream);
  expect(activeStreams).not.toHaveBeenCalled();
  expect(readReply).not.toHaveBeenCalled();
  expect(opened).not.toHaveBeenCalled();
});

it('releases the sender after a server abort following a partial frame without a completion broadcast', async () => {
  join.mockImplementation(async (_id, _signal, deliver) => {
    deliver([{ type: 'text', text: 'Partial reply' }], 0);
    return { aborted: true };
  });
  const ended = vi.fn();
  onStreamSessionEnd(ended);
  const stream = startSend();
  await vi.advanceTimersByTimeAsync(0);
  expect(ended).toHaveBeenCalledWith(expect.objectContaining({ messageId: stream.messageId, aborted: true, joinFailed: true }));
  expect(activeStreams).not.toHaveBeenCalled();
  expect(readReply).not.toHaveBeenCalled();
  expect(opened).not.toHaveBeenCalled();
});

it.each([['agent', 403], [null, 404]] as const)(
  'ends when the saved reply is inaccessible for agent %s, even when the active poll allows the channel',
  async (agentId, status) => {
    const ended = vi.fn();
    onStreamSessionEnd(ended);
    readReply.mockImplementation(() => new Response(null, { status }));
    const stream = startSend(agentId);
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toHaveBeenCalledOnce();
    completeStreamSession(stream);
    await vi.advanceTimersByTimeAsync(3 * STREAM_JOIN_POLL_INTERVAL_MS);
    expect(activeStreams).toHaveBeenCalledOnce();
    expect(readReply).toHaveBeenCalledOnce();
    expect(opened).not.toHaveBeenCalled();
  },
);
