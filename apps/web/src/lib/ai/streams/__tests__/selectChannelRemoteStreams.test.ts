import { describe, it, expect } from 'vitest';
import { selectChannelRemoteStreams } from '../selectChannelRemoteStreams';
import type { PendingStream } from '@/stores/usePendingStreamsStore';

const stream = (overrides: Partial<PendingStream>): PendingStream => ({
  messageId: 'msg-1',
  pageId: 'channel-1',
  conversationId: 'conv-1',
  triggeredBy: { userId: 'user-1', displayName: 'U' },
  parts: [],
  isOwn: false,
  ...overrides,
});

const stateFrom = (streamsByChannel: Record<string, PendingStream[]>) => ({
  getRemotePageStreams: (channelId: string): PendingStream[] => streamsByChannel[channelId] ?? [],
});

const state = stateFrom({
  'agent-1': [
    stream({ messageId: 'm1', pageId: 'agent-1', conversationId: 'conv-active' }),
    stream({ messageId: 'm2', pageId: 'agent-1', conversationId: 'conv-other' }),
  ],
  'agent-2': [stream({ messageId: 'm3', pageId: 'agent-2', conversationId: 'conv-active' })],
});

describe('selectChannelRemoteStreams', () => {
  it('given a page and one of its chats, should return only the streams of that chat on that page', () => {
    const result = selectChannelRemoteStreams(state, { pageId: 'agent-1', conversationId: 'conv-active' });
    expect(result.map((s) => s.messageId)).toEqual(['m1']);
  });

  it('given no chat yet, should return []', () => {
    expect(selectChannelRemoteStreams(state, { pageId: 'agent-1', conversationId: null })).toEqual([]);
  });
});
