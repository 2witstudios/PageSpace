import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { UIMessage } from 'ai';

const calls: string[] = [];
const startGenerationExclusive = vi.fn(async ({ run }: { conversationId: string; run: () => Promise<unknown> }) => {
  calls.push('lock');
  return { result: await run() };
});
const takeOverConversationStreams = vi.fn(async (): Promise<{ aborted: string[]; reconciled: string[] }> => {
  calls.push('takeover');
  return { aborted: [], reconciled: [] };
});
const checkRegenerateTarget = vi.fn(async (): Promise<'ok' | 'user_message_not_found' | 'not_latest_user_message'> => {
  calls.push('check');
  return 'ok';
});
const stillStreaming = vi.fn(async (_ids: string[]): Promise<string[]> => {
  calls.push('poll');
  return [];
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
    checkRegenerateTarget: () => checkRegenerateTarget(),
    stillStreaming: (ids: string[]) => stillStreaming(ids),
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
    expect(calls).toEqual(['check', 'lock', 'takeover', 'supersede']);
  });

  // Review (ag-4jgzzk20, minor): a regenerate the transaction would refuse must not first abort
  // somebody's live generation — e.g. a stale pane retrying an earlier message of a SHARED
  // conversation while a collaborator's answer streams.
  it.each([
    ['user_message_not_found', 404],
    ['not_latest_user_message', 409],
  ] as const)('given a target the read-only check refuses (%s), should answer %i without taking anything over', async (outcome, status) => {
    checkRegenerateTarget.mockResolvedValueOnce(outcome);

    const refusal = await supersedeForRegenerate(args);

    expect(refusal?.status).toBe(status);
    expect(takeOverConversationStreams).not.toHaveBeenCalled();
    expect(supersedeRepliesForRegenerate).not.toHaveBeenCalled();
  });

  // Review (ag-4jgzzk20, minor): the takeover only SIGNALS a same-instance abort; the generation's
  // own onFinish settles its row a moment later. Superseding before that skipped the still-
  // 'streaming' row, which then settled 'interrupted' and active beside the new answer.
  it('given a generation the takeover aborted, should wait for its row to settle before superseding', async () => {
    takeOverConversationStreams.mockImplementationOnce(async () => {
      calls.push('takeover');
      return { aborted: ['m-live'], reconciled: [] };
    });
    stillStreaming
      .mockImplementationOnce(async () => { calls.push('poll'); return ['m-live']; })
      .mockImplementationOnce(async () => { calls.push('poll'); return []; });

    await supersedeForRegenerate(args, { settleTimeoutMs: 1_000, pollMs: 1 });

    expect(stillStreaming).toHaveBeenCalledWith(['m-live']);
    expect(calls).toEqual(['check', 'lock', 'takeover', 'poll', 'poll', 'supersede']);
  });

  it('given an aborted row that never settles, should stop waiting at the bound and supersede what it can', async () => {
    takeOverConversationStreams.mockResolvedValueOnce({ aborted: ['m-stuck'], reconciled: [] });
    stillStreaming.mockResolvedValue(['m-stuck']);

    const refusal = await supersedeForRegenerate(args, { settleTimeoutMs: 20, pollMs: 5 });

    expect(refusal).toBeNull();
    expect(calls.at(-1)).toBe('supersede');
    stillStreaming.mockResolvedValue([]);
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
