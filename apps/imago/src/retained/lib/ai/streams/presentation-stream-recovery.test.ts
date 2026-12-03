// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { join, poll, readReply, opened, fetchPreview } = vi.hoisted(() => ({
  join: vi.fn(), poll: vi.fn(), readReply: vi.fn(), opened: vi.fn(), fetchPreview: vi.fn(),
}));
vi.mock('@/retained/lib/ai/core/stream-join-client', async (original) => ({
  ...await original<typeof import('@/retained/lib/ai/core/stream-join-client')>(),
  consumeStreamJoin: join,
}));
vi.mock('@/retained/lib/ai/core/stream-join-poll-fallback', () => ({ startStreamJoinPollFallback: poll }));
vi.mock('@/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: fetchPreview }));
vi.mock('@/retained/hooks/conversationMessagesLoaders', () => ({ recoverCompletedReplyParts: readReply }));
vi.mock('@/retained/stores/agent-workspace/useAgentWorkspaceStore', () => ({ useAgentWorkspaceStore: {} }));
vi.mock('@/ui/store/transactions', () => ({ dispatch: opened, transactions: { openBackgroundTab: 'openBackgroundTab' } }));

import { StreamJoinError } from '@/retained/lib/ai/core/stream-join-client';
import { createPresentationDelivery } from '@/retained/lib/ai/shared/presentation-actions';
import { completeStreamSession, onStreamSessionEnd, openStreamSession, resetStreamSessionRegistry } from '@/retained/lib/ai/streams/streamSessionRegistry';

const parts = [{
  type: 'tool-open_page_in_tab',
  toolCallId: 'present-once',
  state: 'output-available',
  output: { presentation: 'tab', pageId: 'page' },
}];

function startSend() {
  const messageId = 'reply';
  const conversationId = 'conversation';
  const channelId = 'agent';
  const stream = {
    messageId, conversationId, channelId, isOwn: true, startedAt: new Date().toISOString(),
    triggeredBy: { userId: 'viewer', displayName: 'Viewer' },
  };
  openStreamSession({ ...stream, presentation: createPresentationDelivery({ messageId, conversationId, agentId: channelId }) });
  return stream;
}

beforeEach(() => {
  vi.clearAllMocks();
  readReply.mockResolvedValue(parts);
  fetchPreview.mockResolvedValue(Response.json({ id: 'page', driveId: 'destination' }));
});

afterEach(resetStreamSessionRegistry);

it('survives a retryable join failure and recovers the admitted tab once after completion', async () => {
  join.mockRejectedValue(new StreamJoinError('unavailable', 503));
  const stream = startSend();
  await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());
  expect(readReply).not.toHaveBeenCalled();
  expect(opened).not.toHaveBeenCalled();

  const retire = poll.mock.calls[0][4] as () => void;
  retire();
  await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
  expect(readReply).toHaveBeenCalledWith('agent', 'conversation', 'reply');
  expect(opened).toHaveBeenCalledWith('openBackgroundTab', { path: '/destination/files/page', id: expect.any(String) });
  completeStreamSession(stream);
  expect(readReply).toHaveBeenCalledOnce();
  expect(opened).toHaveBeenCalledOnce();
});

it('does not poll or recover presentation after join authorization is denied', async () => {
  join.mockRejectedValue(new StreamJoinError('forbidden', 403));
  const ended = vi.fn();
  onStreamSessionEnd(ended);
  const stream = startSend();
  await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
  completeStreamSession(stream);
  expect(poll).not.toHaveBeenCalled();
  expect(readReply).not.toHaveBeenCalled();
  expect(opened).not.toHaveBeenCalled();
});
