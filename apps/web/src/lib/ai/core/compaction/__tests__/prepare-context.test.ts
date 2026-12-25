import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../compaction-repository', () => ({
  getState: vi.fn(),
}));
vi.mock('../compaction-service', () => ({
  runCompaction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('next/server', () => ({
  after: vi.fn(),
}));

import { after } from 'next/server';
import { getState } from '../compaction-repository';
import { runCompaction } from '../compaction-service';
import { prepareConversationContext, readSummaryBeforeHistory, SUMMARY_NOT_SHOWN } from '../prepare-context';
import { isSyntheticSummaryMessage, type CompactionMessage } from '@pagespace/lib/ai/context-window';

const mockGetState = vi.mocked(getState);
const mockAfter = vi.mocked(after);

function msg(id: string, role: 'user' | 'assistant', text: string, at: string): CompactionMessage {
  return { id, role, parts: [{ type: 'text', text }], createdAt: new Date(at) };
}

/** Small alternating history, well under any threshold. */
function smallHistory(): CompactionMessage[] {
  return [
    msg('m1', 'user', 'hello', '2024-01-01T00:00:01Z'),
    msg('m2', 'assistant', 'hi', '2024-01-01T00:00:02Z'),
    msg('m3', 'user', 'next question', '2024-01-01T00:00:03Z'),
    msg('m4', 'assistant', 'next answer', '2024-01-01T00:00:04Z'),
  ];
}

/** Big alternating history that exceeds 75% of the default 200k window. */
function hugeHistory(): CompactionMessage[] {
  const big = 'x'.repeat(80_000); // ≈20k tokens per message
  const out: CompactionMessage[] = [];
  for (let i = 0; i < 10; i++) {
    out.push(
      msg(`m${i}`, i % 2 === 0 ? 'user' : 'assistant', big, `2024-01-01T00:00:${String(i).padStart(2, '0')}Z`)
    );
  }
  return out;
}

const baseParams = {
  conversationId: 'conv-1',
  source: 'page' as const,
  pageId: 'page-1',
  summaryState: null,
  model: 'some-unknown-model',
  provider: 'openrouter',
  spend: { kind: 'drive' as const, driveId: 'drive-1', chosen: 'drive_wallet' as const, conversationId: 'conv-1' },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetState.mockResolvedValue(null);
});

describe('prepareConversationContext — authenticated gate', () => {
  it('authenticated non-admin users run through the compaction path (under threshold: messages unchanged)', async () => {
    const messages = smallHistory();

    const result = await prepareConversationContext({
      ...baseParams,
      messages,
      user: { id: 'u1', role: 'user' },
    });

    expect(result.messages).toEqual(messages); // same content; gate is open so a new array is returned
    expect(result.pendingCompaction).toBeNull();
    result.scheduleCompaction();
    expect(mockAfter).not.toHaveBeenCalled(); // no compaction needed (under threshold)
  });

  it('null user is treated as unauthenticated (fail closed — exact passthrough)', async () => {
    const messages = smallHistory();

    const result = await prepareConversationContext({
      ...baseParams,
      messages,
      user: null,
    });

    expect(result.messages).toBe(messages); // exact same reference — true passthrough
  });

  it('readSummaryBeforeHistory reads the chat\'s own summary, and nothing for an unauthenticated caller', async () => {
    const scope = { source: 'page' as const, pageId: 'page-1' };
    expect(await readSummaryBeforeHistory('conv-1', scope, null)).toBeNull();
    expect(mockGetState).not.toHaveBeenCalled();
    await readSummaryBeforeHistory('conv-1', scope, { id: 'u1' });
    expect(mockGetState).toHaveBeenCalledWith('conv-1', scope);
  });
});

describe('prepareConversationContext — admin path', () => {
  it('under threshold with no stored state: messages unchanged, no compaction planned', async () => {
    const messages = smallHistory();

    const result = await prepareConversationContext({
      ...baseParams,
      messages,
      user: { id: 'u1', role: 'admin' },
    });

    expect(result.messages).toEqual(messages);
    expect(result.pendingCompaction).toBeNull();
    result.scheduleCompaction();
    expect(mockAfter).not.toHaveBeenCalled();
  });

  it('with stored state: synthetic summary message is prepended and pre-pointer messages are cut', async () => {
    const messages = smallHistory();
    const summaryState = {
      conversationId: 'conv-1',
      source: 'page' as const,
      pageId: 'page-1',
      summary: 'Earlier the user asked about X.',
      summaryTokens: 10,
      compactedUpToMessageId: 'm2',
      compactedUpToCreatedAt: new Date('2024-01-01T00:00:02Z'),
      summaryVersion: 1,
      summarizerModel: 'openai/gpt-test',
      lastCompactedAt: new Date('2024-01-01T01:00:00Z'),
      createdAt: new Date('2024-01-01T01:00:00Z'),
      updatedAt: new Date('2024-01-01T01:00:00Z'),
    };

    const result = await prepareConversationContext({
      ...baseParams,
      summaryState,
      messages,
      user: { id: 'u1', role: 'admin' },
    });

    expect(isSyntheticSummaryMessage(result.messages[0])).toBe(true);
    // Tail starts after the pointer (m2) at the next user turn (m3)
    expect(result.messages.slice(1).map((m) => m.id)).toEqual(['m3', 'm4']);
  });

  it('asks whether the summary may be shown only when there is one, and puts one line in its place when it may not', async () => {
    const maySeeSummary = vi.fn(async () => false);
    const params = { ...baseParams, messages: smallHistory(), user: { id: 'u1', role: 'user' as const }, maySeeSummary };
    expect((await prepareConversationContext(params)).summaryWithheld).toBe(false);
    expect(maySeeSummary).not.toHaveBeenCalled();

    const at = new Date('2024-01-01T01:00:00Z');
    const summaryState = {
      conversationId: 'conv-1', source: 'page' as const, pageId: 'page-1', summary: 'Earlier the user asked about X.', summaryTokens: 10,
      compactedUpToMessageId: 'm2', compactedUpToCreatedAt: new Date('2024-01-01T00:00:02Z'), summaryVersion: 1,
      summarizerModel: 'openai/gpt-test', lastCompactedAt: at, createdAt: at, updatedAt: at,
    };
    const result = await prepareConversationContext({ ...params, summaryState });
    expect(result.summaryWithheld).toBe(true);
    expect(JSON.stringify(result.messages[0])).toContain(SUMMARY_NOT_SHOWN);
    expect(JSON.stringify(result.messages)).not.toContain('asked about X');
    // What the summary covers stays cut.
    expect(result.messages.slice(1).map((m) => m.id)).toEqual(['m3', 'm4']);
  });

  it('over the soft threshold: emits pendingCompaction and scheduleCompaction registers it via after()', async () => {
    const messages = hugeHistory();

    const result = await prepareConversationContext({
      ...baseParams,
      messages,
      user: { id: 'u1', role: 'admin' },
    });

    expect(result.pendingCompaction).not.toBeNull();
    expect(result.pendingCompaction).toMatchObject({
      conversationId: 'conv-1',
      source: 'page',
      pageId: 'page-1',
      userId: 'u1',
      provider: 'openrouter',
      model: 'some-unknown-model',
    });
    result.scheduleCompaction();
    expect(mockAfter).toHaveBeenCalledTimes(1);

    // Invoking the registered callback runs the compaction with the pending params
    const registered = mockAfter.mock.calls[0][0] as () => void;
    registered();
    expect(runCompaction).toHaveBeenCalledWith(result.pendingCompaction);
  });

  it('SPEND-1 (partial) the compaction a turn plans carries the turn\'s own spend target, so its gate reserves where the turn spent', async () => {
    const result = await prepareConversationContext({
      ...baseParams,
      messages: hugeHistory(),
      user: { id: 'u1', role: 'user' },
    });
    expect(result.pendingCompaction?.spend).toEqual(baseParams.spend);
  });
});

describe('prepareConversationContext — compaction after a context overflow (CHAT-7)', () => {
  const mockRun = vi.mocked(runCompaction);

  it('runs a compaction of the earlier turns at once, on the turn\'s own spend and key, even under every threshold', async () => {
    const messages = [...smallHistory(), msg('m5', 'user', 'the active turn', '2024-01-01T00:00:05Z')];
    const result = await prepareConversationContext({
      ...baseParams,
      messages,
      user: { id: 'u1', role: 'user' },
      keySource: 'managed',
      contentDriveIds: ['drive-2'],
    });
    expect(result.pendingCompaction, 'nothing is planned at turn start').toBeNull();

    const started = result.scheduleOverflowCompaction({ reportedLimitTokens: 1_000 });

    expect(started, 'reports that a compaction started').toBe(true);
    expect(mockAfter, 'not deferred until the response ends').not.toHaveBeenCalled();
    expect(mockRun).toHaveBeenCalledTimes(1);
    const params = mockRun.mock.calls[0][0];
    expect({
      ids: params.plan.messagesToSummarize.map((m) => m.id),
      upTo: params.plan.compactedUpToMessageId,
      turnKeySource: params.turnKeySource,
      contentDriveIds: params.contentDriveIds,
      spend: params.spend,
      userId: params.userId,
      bypassCooldown: params.bypassCooldown,
    }).toEqual({
      ids: ['m1', 'm2', 'm3', 'm4'],
      upTo: 'm4',
      turnKeySource: 'managed',
      contentDriveIds: ['drive-2'],
      spend: baseParams.spend,
      userId: 'u1',
      bypassCooldown: true,
    });
  });

  it('runs it once, and the end-of-turn schedule does not run a second', async () => {
    const result = await prepareConversationContext({
      ...baseParams,
      messages: hugeHistory(),
      user: { id: 'u1', role: 'user' },
    });
    expect(result.pendingCompaction, 'the huge history already planned one at turn start').not.toBeNull();

    result.scheduleOverflowCompaction();
    result.scheduleOverflowCompaction();
    result.scheduleCompaction();

    expect({ runs: mockRun.mock.calls.length, deferred: mockAfter.mock.calls.length }).toEqual({ runs: 1, deferred: 0 });
  });

  it('does nothing when the only turn is the active one, or for an unauthenticated caller', async () => {
    const single = await prepareConversationContext({
      ...baseParams,
      messages: [msg('m1', 'user', 'only turn', '2024-01-01T00:00:01Z')],
      user: { id: 'u1', role: 'user' },
    });
    const anonymous = await prepareConversationContext({ ...baseParams, messages: smallHistory(), user: null });

    expect([single.scheduleOverflowCompaction(), anonymous.scheduleOverflowCompaction()], 'reports that none started').toEqual([false, false]);
    expect(mockRun).not.toHaveBeenCalled();
  });
});
