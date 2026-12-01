import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { UIMessage } from 'ai';

const calls: string[] = [];
const startGenerationExclusive = vi.fn(async ({ run }: { conversationId: string; run: () => Promise<unknown> }) => {
  calls.push('lock');
  return { result: await run() };
});
const takeOverConversationStreams = vi.fn(async () => {
  calls.push('takeover');
  return { aborted: [], reconciled: [] };
});
const supersedeRepliesForRegenerate = vi.fn(async () => {
  calls.push('supersede');
  return { outcome: 'superseded' as const, supersededIds: ['a1'] };
});

vi.mock('@/lib/ai/core/start-generation-exclusive', () => ({
  startGenerationExclusive: (args: { conversationId: string; run: () => Promise<unknown> }) => startGenerationExclusive(args),
}));
vi.mock('@/lib/ai/core/stream-takeover', () => ({
  takeOverConversationStreams: () => takeOverConversationStreams(),
}));
vi.mock('@/lib/repositories/message-repository', () => ({
  messageRepository: {
    supersedeRepliesForRegenerate: () => supersedeRepliesForRegenerate(),
    getMessageInConversation: vi.fn(),
  },
}));
vi.mock('@pagespace/lib/logging/logger-config', () => {
  const silent: Record<string, unknown> = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() };
  silent.child = () => silent;
  return { loggers: new Proxy({}, { get: () => silent }) };
});

import { supersedeForRegenerate, visionRefusalFor } from '../regenerate-turn';

const args = {
  conversationId: 'c1',
  channelId: 'page-1',
  userMessageId: 'u1',
  scope: { kind: 'page' as const, pageId: 'page-1' },
  legacyChannelId: 'page-1',
  triggeredBy: { userId: 'user-1', displayName: 'Ada', browserSessionId: 'b1' },
};

describe('supersedeForRegenerate (CHAT-3)', () => {
  beforeEach(() => {
    calls.length = 0;
    vi.clearAllMocks();
  });

  // Review (/code-review on #3070): a reply still 'streaming' — a run just stopped, or orphaned by a
  // crash — is skipped by the supersede, which must not tombstone a row a live writer still owns.
  // Taking the conversation over FIRST aborts and settles it, so the supersede then sees it settled
  // and retires it with the rest; it can no longer survive next to the regenerated answer.
  it('takes the conversation over, under the per-conversation lock, before superseding', async () => {
    const refusal = await supersedeForRegenerate(args);

    expect(refusal).toBeNull();
    expect(calls).toEqual(['lock', 'takeover', 'supersede']);
  });
});

describe('visionRefusalFor', () => {
  const withImage = {
    id: 'u1',
    role: 'user',
    parts: [{ type: 'file', url: 'data:image/png;base64,AAAA', mediaType: 'image/png' }],
  } as unknown as UIMessage;
  const textOnly = { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'hi' }] } as UIMessage;

  // Review (/code-review on #3070): a regenerate carries no new message, so the vision check that
  // ran on the send skipped the images of the message being re-answered.
  it('given images and a model without vision, should refuse with the send\'s 400', async () => {
    const refusal = visionRefusalFor(withImage, 'gpt-3.5-turbo');

    expect(refusal?.status).toBe(400);
    expect((await refusal!.json()).error).toMatch(/does not support image attachments/);
  });

  it('given images and a vision model, or no images, or no model chosen, should allow it', () => {
    expect(visionRefusalFor(withImage, 'gpt-4o')).toBeNull();
    expect(visionRefusalFor(textOnly, 'gpt-3.5-turbo')).toBeNull();
    expect(visionRefusalFor(withImage, undefined)).toBeNull();
  });
});
