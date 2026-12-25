import { describe, it, expect } from 'vitest';
import {
  applyPointerCut,
  findUserTurnCut,
  validateTailIntegrity,
  formatSummaryMessage,
  stripNonTextForSummarizer,
  buildModelContext,
  capToolResultSize,
} from '../context-window';
import type { CompactionMessage, CompactionState } from '../context-window';

// --- helpers ---

function makeUser(id: string, text: string, createdAt?: Date): CompactionMessage {
  return {
    id,
    role: 'user',
    parts: [{ type: 'text', text }],
    createdAt: createdAt ?? new Date(`2024-01-01T00:00:${String(parseInt(id.replace(/\D/g, ''), 10)).padStart(2, '0')}Z`),
  };
}

function makeAssistant(id: string, text: string, createdAt?: Date): CompactionMessage {
  return {
    id,
    role: 'assistant',
    parts: [{ type: 'text', text }],
    createdAt: createdAt ?? new Date(`2024-01-01T00:00:${String(parseInt(id.replace(/\D/g, ''), 10)).padStart(2, '0')}Z`),
  };
}

function makeAssistantWithTool(id: string, toolCallId: string, createdAt?: Date): CompactionMessage {
  return {
    id,
    role: 'assistant',
    parts: [
      { type: 'tool-call', toolCallId, toolName: 'read_page', args: {} },
      { type: 'tool-result', toolCallId, result: 'page content' },
    ],
    createdAt: createdAt ?? new Date(`2024-01-01T00:00:${String(parseInt(id.replace(/\D/g, ''), 10)).padStart(2, '0')}Z`),
  };
}

// 10 messages: u1 a2 u3 a4 u5 a6 u7 a8 u9 a10
const TEN_MSGS: CompactionMessage[] = [
  makeUser('m1', 'hello world'),
  makeAssistant('m2', 'hi there'),
  makeUser('m3', 'how are you?'),
  makeAssistant('m4', 'im fine'),
  makeUser('m5', 'tell me about X'),
  makeAssistant('m6', 'X is great'),
  makeUser('m7', 'what about Y'),
  makeAssistant('m8', 'Y is also good'),
  makeUser('m9', 'and Z?'),
  makeAssistant('m10', 'Z is excellent'),
];

// --- applyPointerCut ---

describe('applyPointerCut', () => {
  it('returns 0 when compaction is null', () => {
    expect(applyPointerCut(TEN_MSGS, null)).toBe(0);
  });

  it('returns index after the matched message id', () => {
    const compaction = {
      compactedUpToMessageId: 'm4',
      compactedUpToCreatedAt: TEN_MSGS[3].createdAt!,
    };
    expect(applyPointerCut(TEN_MSGS, compaction)).toBe(4); // m5 is at index 4
  });

  it('falls back to createdAt when id is missing from messages', () => {
    const cutAt = new Date('2024-01-01T00:00:04Z');
    const compaction = {
      compactedUpToMessageId: 'ghost-id',
      compactedUpToCreatedAt: cutAt,
    };
    // m5 has id 'm5', createdAt '...05Z' which is > cutAt
    // m5 is user, so walk-forward lands on it
    const idx = applyPointerCut(TEN_MSGS, compaction);
    expect(TEN_MSGS[idx].role).toBe('user');
  });

  it('walks forward past non-user messages after createdAt cut', () => {
    // Insert an assistant message right after the pointer so we skip it
    const msgs: CompactionMessage[] = [
      makeUser('u1', 'hi', new Date('2024-01-01T00:00:01Z')),
      makeAssistant('a2', 'hey', new Date('2024-01-01T00:00:02Z')),
      makeAssistant('a3', 'more', new Date('2024-01-01T00:00:03Z')),
      makeUser('u4', 'next', new Date('2024-01-01T00:00:04Z')),
    ];
    const compaction = {
      compactedUpToMessageId: 'ghost',
      compactedUpToCreatedAt: new Date('2024-01-01T00:00:01Z'),
    };
    const idx = applyPointerCut(msgs, compaction);
    expect(msgs[idx].role).toBe('user');
    expect(msgs[idx].id).toBe('u4');
  });

  it('returns messages.length when all messages are at or before createdAt', () => {
    const compaction = {
      compactedUpToMessageId: 'ghost',
      compactedUpToCreatedAt: new Date('2099-01-01T00:00:00Z'),
    };
    expect(applyPointerCut(TEN_MSGS, compaction)).toBe(TEN_MSGS.length);
  });
});

// --- findUserTurnCut ---

describe('findUserTurnCut', () => {
  it('returns 0 when all messages fit within target budget', () => {
    // Very large context window → all fit
    const idx = findUserTurnCut(TEN_MSGS, {
      contextWindow: 10_000_000,
      systemPromptTokens: 0,
      toolTokens: 0,
      summaryTokens: 0,
      targetRatio: 0.4,
    });
    expect(idx).toBe(0);
  });

  it('returns an index pointing at a user-role message', () => {
    // Small context window forces a cut
    const idx = findUserTurnCut(TEN_MSGS, {
      contextWindow: 200,
      systemPromptTokens: 0,
      toolTokens: 0,
      summaryTokens: 0,
      targetRatio: 0.4,
    });
    if (idx > 0 && idx < TEN_MSGS.length) {
      expect(TEN_MSGS[idx].role).toBe('user');
    }
  });

  it('never cuts past the end of the array', () => {
    const idx = findUserTurnCut(TEN_MSGS, {
      contextWindow: 10,
      systemPromptTokens: 5,
      toolTokens: 5,
      summaryTokens: 0,
      targetRatio: 0.4,
    });
    expect(idx).toBeLessThanOrEqual(TEN_MSGS.length);
  });
});

// --- validateTailIntegrity ---

describe('validateTailIntegrity', () => {
  it('passes for empty tail', () => {
    expect(validateTailIntegrity([])).toBe(true);
  });

  it('passes when tail starts with a user message', () => {
    expect(validateTailIntegrity(TEN_MSGS)).toBe(true);
  });

  it('fails when tail starts with assistant', () => {
    const tail = [makeAssistant('a1', 'hi'), makeUser('u2', 'hello')];
    expect(validateTailIntegrity(tail)).toBe(false);
  });

  it('passes with tool-call + tool-result pairs in the same message', () => {
    const msgs: CompactionMessage[] = [
      makeUser('u1', 'do it'),
      makeAssistantWithTool('a2', 'tc1'),
    ];
    expect(validateTailIntegrity(msgs)).toBe(true);
  });

  it('fails when tool-result has no matching tool-call in message', () => {
    const orphan: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'tool-result', toolCallId: 'tc-orphan', result: 'data' },
      ],
    };
    expect(validateTailIntegrity([makeUser('u1', 'hi'), orphan])).toBe(false);
  });
});

// --- formatSummaryMessage ---

describe('formatSummaryMessage', () => {
  it('wraps summary in conversation_summary tags', () => {
    const msg = formatSummaryMessage('some summary');
    expect(msg.role).toBe('user');
    const text = msg.parts?.find((p) => p.type === 'text')?.text ?? '';
    expect(text).toContain('<conversation_summary>');
    expect(text).toContain('some summary');
    expect(text).toContain('</conversation_summary>');
  });

  it('includes a retrieval hint', () => {
    const msg = formatSummaryMessage('x');
    const text = msg.parts?.find((p) => p.type === 'text')?.text ?? '';
    expect(text.toLowerCase()).toMatch(/read_conversation|regex_search/);
  });
});

// --- stripNonTextForSummarizer ---

describe('stripNonTextForSummarizer', () => {
  it('returns text parts unchanged', () => {
    const msgs: CompactionMessage[] = [makeUser('u1', 'hello')];
    const result = stripNonTextForSummarizer(msgs);
    expect(result[0].parts).toEqual(msgs[0].parts);
  });

  it('replaces file parts with attachment placeholders', () => {
    const withFile: CompactionMessage = {
      id: 'u1',
      role: 'user',
      parts: [
        { type: 'text', text: 'see this' },
        { type: 'file', filename: 'report.pdf', mediaType: 'application/pdf' },
      ],
    };
    const result = stripNonTextForSummarizer([withFile]);
    const parts = result[0].parts ?? [];
    expect(parts.some((p) => p.type === 'text' && p.text?.includes('[attachment:'))).toBe(true);
    expect(parts.every((p) => p.type !== 'file')).toBe(true);
  });
});

// --- buildModelContext ---

describe('buildModelContext', () => {
  const COMPACTION: CompactionState = {
    summaryVersion: 1,
    compactedUpToMessageId: 'm2',
    compactedUpToCreatedAt: TEN_MSGS[1].createdAt!,
    summary: 'Prior summary.',
    summaryTokens: 10,
    lastCompactedAt: new Date('2024-01-01T00:00:00Z'),
    summarizerModel: 'test-model',
  };

  // Regression: the admin-only Z.ai `glm` provider sends BARE model ids, which
  // getContextWindowSize could not resolve — every glm conversation budgeted against
  // the 200k conservative default instead of the model's real window. A ~160k-token
  // history on glm-5.3-flash (1,310,720) is 0.12 of the real window but 0.80 of the
  // default, i.e. past the 0.75 trigger ratio: it compacted for no reason.
  it('budgets a bare glm id against its real window, not the 200k default', () => {
    // 640k chars / 4 chars-per-token = ~160k tokens.
    const huge: CompactionMessage[] = [
      makeUser('m1', 'x'.repeat(640_000)),
      makeAssistant('m2', 'ok'),
    ];

    const real = buildModelContext({
      messages: huge,
      compaction: null,
      model: 'glm-5.3-flash',
      provider: 'glm',
      systemPromptTokens: 0,
      toolTokens: 0,
    });
    expect(real.needsCompaction).toBe(false);
    expect(real.emergencyTruncated).toBe(false);
    expect(real.tailMessages.length).toBe(huge.length);

    // Control: an id the catalog does not know still falls back to 200k, where the
    // very same history is over the trigger ratio — proving the assertion above is
    // about the window lookup and not about the history being small.
    const fallback = buildModelContext({
      messages: huge,
      compaction: null,
      model: 'glm-9.9-imaginary',
      provider: 'glm',
      systemPromptTokens: 0,
      toolTokens: 0,
    });
    expect(fallback.needsCompaction).toBe(true);
  });

  it('passthrough: returns all messages when well under threshold', () => {
    const result = buildModelContext({
      messages: TEN_MSGS,
      compaction: null,
      model: 'test-model',
      provider: 'openrouter',
      systemPromptTokens: 0,
      toolTokens: 0,
    });
    expect(result.tailMessages.length).toBe(TEN_MSGS.length);
    expect(result.summaryMessage).toBeNull();
    expect(result.compactionPlan).toBeNull();
    expect(result.emergencyTruncated).toBe(false);
  });

  it('applies pointer cut when compaction state is provided', () => {
    const result = buildModelContext({
      messages: TEN_MSGS,
      compaction: COMPACTION,
      model: 'test-model',
      provider: 'openrouter',
      systemPromptTokens: 0,
      toolTokens: 0,
    });
    // tail starts at m3 (index 2), skipping m1/m2
    expect(result.tailMessages[0].id).toBe('m3');
    expect(result.summaryMessage).not.toBeNull();
  });

  it('emits soft compaction plan when over triggerRatio', () => {
    // Fill context by using a tiny context window and lots of messages
    const bigMessages: CompactionMessage[] = [];
    for (let i = 1; i <= 20; i++) {
      bigMessages.push(makeUser(`u${i}`, 'a'.repeat(200)));
      bigMessages.push(makeAssistant(`a${i}`, 'b'.repeat(200)));
    }
    const result = buildModelContext({
      messages: bigMessages,
      compaction: null,
      model: 'gpt-3.5', // small 16k window
      provider: 'openai',
      systemPromptTokens: 0,
      toolTokens: 0,
      config: { triggerRatio: 0.01, hardRatio: 0.95, targetRatio: 0.005, minTailMessages: 2 },
    });
    expect(result.needsCompaction).toBe(true);
    if (result.compactionPlan) {
      expect(result.compactionPlan.reason).toBe('over-soft-threshold');
      // Tail messages returned UNCHANGED (soft = plan for next request)
      expect(result.tailMessages.length).toBe(bigMessages.length);
      expect(result.emergencyTruncated).toBe(false);
    }
  });

  it('truncates inline on hard threshold', () => {
    const bigMessages: CompactionMessage[] = [];
    for (let i = 1; i <= 20; i++) {
      bigMessages.push(makeUser(`u${i}`, 'a'.repeat(300)));
      bigMessages.push(makeAssistant(`a${i}`, 'b'.repeat(300)));
    }
    const result = buildModelContext({
      messages: bigMessages,
      compaction: null,
      model: 'gpt-3.5',
      provider: 'openai',
      systemPromptTokens: 0,
      toolTokens: 0,
      config: { triggerRatio: 0.01, hardRatio: 0.01, targetRatio: 0.005, minTailMessages: 2 },
    });
    expect(result.emergencyTruncated).toBe(true);
    expect(result.tailMessages.length).toBeLessThan(bigMessages.length);
    if (result.tailMessages.length > 0) {
      expect(result.tailMessages[0].role).toBe('user');
    }
  });

  it('emits summary-over-cap plan when summary exceeds maxSummaryTokens', () => {
    const overCapCompaction: CompactionState = {
      ...COMPACTION,
      summaryTokens: 99999,
    };
    const result = buildModelContext({
      messages: TEN_MSGS,
      compaction: overCapCompaction,
      model: 'test-model',
      provider: 'openrouter',
      systemPromptTokens: 0,
      toolTokens: 0,
      config: { maxSummaryTokens: 100 },
    });
    expect(result.compactionPlan?.reason).toBe('summary-over-cap');
  });

  it('never compacts away the active (last) turn', () => {
    const msgs: CompactionMessage[] = [
      makeUser('u1', 'a'.repeat(1000)),
      makeAssistant('a1', 'b'.repeat(1000)),
      makeUser('u2', 'the active turn'),
    ];
    const result = buildModelContext({
      messages: msgs,
      compaction: null,
      model: 'gpt-3.5',
      provider: 'openai',
      systemPromptTokens: 0,
      toolTokens: 0,
      config: { triggerRatio: 0.01, hardRatio: 0.01, targetRatio: 0.005, minTailMessages: 1 },
    });
    const last = result.tailMessages[result.tailMessages.length - 1];
    expect(last?.id).toBe('u2');
  });

  it('respects minTailMessages guard', () => {
    const msgs: CompactionMessage[] = [];
    for (let i = 1; i <= 4; i++) {
      msgs.push(makeUser(`u${i}`, 'a'.repeat(500)));
      msgs.push(makeAssistant(`a${i}`, 'b'.repeat(500)));
    }
    const result = buildModelContext({
      messages: msgs,
      compaction: null,
      model: 'gpt-3.5',
      provider: 'openai',
      systemPromptTokens: 0,
      toolTokens: 0,
      config: { triggerRatio: 0.01, hardRatio: 0.01, targetRatio: 0.005, minTailMessages: 8 },
    });
    // minTailMessages = 8, we only have 8 total → no cut possible
    expect(result.emergencyTruncated).toBe(false);
  });

  it('recovers a tail that starts mid-turn by advancing to the next user message (integrity gate)', () => {
    // History starting with an assistant message (edited/imported conversations):
    // the integrity gate must advance the cut to the first user turn.
    const messages: CompactionMessage[] = [
      makeAssistant('a0', 'orphan assistant opener'),
      makeUser('u1', 'real first question'),
      makeAssistant('a1', 'answer'),
    ];
    const result = buildModelContext({
      messages,
      compaction: null,
      model: 'gpt-3.5',
      provider: 'openai',
      systemPromptTokens: 0,
      toolTokens: 0,
    });
    expect(result.tailMessages[0]?.role).toBe('user');
    expect(result.tailMessages.map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('caps oversized tool-result strings (capToolResultSize safety net)', () => {
    // Build a message with a 40k-token tool-result so that minTailMessages=1 would
    // normally prevent a whole-message cut but the cap still trims within the message.
    const bigResult = 'x'.repeat(20_000); // well above the 8000-char cap
    const messages: CompactionMessage[] = [
      makeUser('u1', 'read this page'),
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'tool-call', toolCallId: 'tc1', toolName: 'read_page', args: {} },
          { type: 'tool-result', toolCallId: 'tc1', result: bigResult },
        ],
        createdAt: new Date('2024-01-01T00:00:02Z'),
      },
    ];
    const result = buildModelContext({
      messages,
      compaction: null,
      model: 'gpt-3.5',
      provider: 'openai',
      systemPromptTokens: 0,
      toolTokens: 0,
      config: { triggerRatio: 0.01, hardRatio: 0.01, targetRatio: 0.005, minTailMessages: 2 },
    });
    const resultPart = result.tailMessages
      .flatMap((m) => m.parts ?? [])
      .find((p) => p.type === 'tool-result');
    expect(typeof resultPart?.result).toBe('string');
    expect((resultPart?.result as string).length).toBeLessThan(bigResult.length);
    expect((resultPart?.result as string)).toContain('[truncated:');
  });

  it('gives an oversized approved read as text, and says PageSpace shortened it, on the turn that resumes on it', () => {
    const bytes = Buffer.alloc(12_000, 117);
    const contentB64 = bytes.toString('base64');
    const output = { challengeId: 'ch_1', outcome: 'allowed', scope: 'once', read: { found: true, contentB64, truncated: false } };
    const approvedReadPart = {
      type: 'tool-request_env_approval', toolCallId: 'read-1', state: 'output-available', input: { challengeId: 'ch_1' }, output,
    };
    const result = buildModelContext({
      messages: [
        makeUser('u1', 'Read the file.'),
        {
          id: 'a1', role: 'assistant', createdAt: new Date('2024-01-01T00:00:02Z'),
          parts: [approvedReadPart],
        },
      ],
      compaction: null, model: 'gpt-3.5', provider: 'openai', systemPromptTokens: 0, toolTokens: 0,
    });
    const part = result.tailMessages.flatMap((message) => message.parts ?? []).find(({ type }) => type === 'tool-request_env_approval');
    const resumed = part?.output as { read: { content: string; truncated: boolean; notice: string } };
    expect(resumed).toMatchObject({ challengeId: 'ch_1', outcome: 'allowed', scope: 'once', read: { found: true, truncated: true } });
    expect(JSON.stringify(resumed).length).toBeLessThanOrEqual(8_000);
    expect(resumed.read.content).toMatch(/^u{5000,}\n\[truncated: showing \d+ of 12000 chars\]$/);
    expect(resumed.read.notice).toMatch(/PageSpace shortened/);
    expect(resumed.read.notice).toMatch(/whole file was read/i);
    expect(JSON.stringify(resumed)).not.toMatch(/contentB64|came back|ask the owner/i);
    expect(output.read.contentB64).toBe(contentB64);
  });

  it('describes an approved binary over the cap in full on the turn that resumes on it', () => {
    const zip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(12_000, 0x9c)]);
    const output = { challengeId: 'ch_1', outcome: 'allowed', scope: 'once', read: { found: true, contentB64: zip.toString('base64'), truncated: false } };
    const result = buildModelContext({
      messages: [makeUser('u1', 'Read it.'), { id: 'a1', role: 'assistant', createdAt: new Date('2024-01-01T00:00:02Z'), parts: [{ type: 'tool-request_env_approval', toolCallId: 'read-1', state: 'output-available', input: {}, output }] } as never],
      compaction: null, model: 'gpt-3.5', provider: 'openai', systemPromptTokens: 0, toolTokens: 0,
    });
    expect(result.tailMessages[1].parts?.[0].output).toMatchObject({ read: { truncated: false, message: expect.stringMatching(/archive, 12\.0 KB/) } });
  });

  it('leaves a whole approved image for the turn that resumes on it, and only that turn', () => {
    // A real PNG padded past the 8,000-character cap with a text chunk.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGM8ISfHAAZMEIqBgQEAEy4BCM4gtFgAAAAASUVORK5CYII=', 'base64');
    const chunk = Buffer.alloc(9_012);
    chunk.writeUInt32BE(9_000, 0);
    chunk.write('tEXt', 4, 'latin1');
    const contentB64 = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]).toString('base64');
    const output = { challengeId: 'ch_1', outcome: 'allowed', scope: 'once', read: { found: true, contentB64, truncated: false } };
    const paused = {
      id: 'a1', role: 'assistant' as const, createdAt: new Date('2024-01-01T00:00:02Z'),
      parts: [{ type: 'tool-request_env_approval', toolCallId: 'read-1', state: 'output-available', input: { challengeId: 'ch_1' }, output }],
    };
    const seen = (messages: Parameters<typeof buildModelContext>[0]['messages']) =>
      buildModelContext({ messages, compaction: null, model: 'gpt-3.5', provider: 'openai', systemPromptTokens: 0, toolTokens: 0 })
        .tailMessages.flatMap((message) => message.parts ?? []).find(({ type }) => type === 'tool-request_env_approval')?.output as typeof output;

    expect(seen([makeUser('u1', 'Look.'), paused])).toEqual(output);
    const later = seen([makeUser('u1', 'Look.'), paused, makeUser('u2', 'Thanks.')]);
    expect(later.read).toMatchObject({ found: true, truncated: false, message: expect.stringMatching(/image\/png.*not kept/) });
    // The turn that read it may have had a model that sees no images.
    expect(JSON.stringify(later)).toMatch(/only if its model could see images/);
    expect(JSON.stringify(later)).not.toMatch(/contentB64|owner|already shown/);
  });

  it('gives a later turn the text of an approved read, not its base64', () => {
    const output = { challengeId: 'ch_1', outcome: 'allowed', scope: 'once', read: { found: true, contentB64: Buffer.from('Привет').toString('base64'), truncated: false } };
    const result = buildModelContext({
      messages: [
        makeUser('u1', 'Read it.'),
        { id: 'a1', role: 'assistant', createdAt: new Date('2024-01-01T00:00:02Z'), parts: [{ type: 'tool-request_env_approval', toolCallId: 'read-1', state: 'output-available', input: {}, output }] } as never,
        makeUser('u2', 'Thanks.'),
      ],
      compaction: null, model: 'gpt-3.5', provider: 'openai', systemPromptTokens: 0, toolTokens: 0,
    });
    expect(result.tailMessages[1].parts?.[0].output).toEqual({ ...output, read: { found: true, content: 'Привет', truncated: false } });
  });

  it('keeps the tail unchanged when only an intra-message orphan tool-result fails validation', () => {
    // Orphan tool-results inside a message are repaired upstream by
    // sanitizeMessagesForModel — moving the cut cannot fix them, so the gate
    // must not discard user turns over it.
    const messages: CompactionMessage[] = [
      makeUser('u1', 'question'),
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'tool-result', toolCallId: 'missing-call', result: 'data' }],
        createdAt: new Date('2024-01-01T00:00:02Z'),
      },
    ];
    const result = buildModelContext({
      messages,
      compaction: null,
      model: 'gpt-3.5',
      provider: 'openai',
      systemPromptTokens: 0,
      toolTokens: 0,
    });
    expect(result.tailMessages.map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('compaction plan has cutBeforeIndex pointing at a user turn in the original messages (capToolResultSize suite lives below)', () => {
    const bigMessages: CompactionMessage[] = [];
    for (let i = 1; i <= 12; i++) {
      bigMessages.push(makeUser(`u${i}`, 'a'.repeat(200)));
      bigMessages.push(makeAssistant(`a${i}`, 'b'.repeat(200)));
    }
    const result = buildModelContext({
      messages: bigMessages,
      compaction: null,
      model: 'gpt-3.5',
      provider: 'openai',
      systemPromptTokens: 0,
      toolTokens: 0,
      config: { triggerRatio: 0.01, hardRatio: 0.95, targetRatio: 0.005, minTailMessages: 2 },
    });
    if (result.compactionPlan && result.compactionPlan.cutBeforeIndex < bigMessages.length) {
      expect(bigMessages[result.compactionPlan.cutBeforeIndex].role).toBe('user');
    }
  });
});

// --- capToolResultSize ---

describe('capToolResultSize', () => {
  function makeToolResult(id: string, result: string): CompactionMessage {
    return {
      id,
      role: 'assistant',
      parts: [
        { type: 'tool-call', toolCallId: id, toolName: 'read_page', args: {} },
        { type: 'tool-result', toolCallId: id, result },
      ],
    };
  }

  it('leaves messages with no parts unchanged', () => {
    const msgs: CompactionMessage[] = [makeUser('u1', 'hi')];
    expect(capToolResultSize(msgs, 100)).toEqual(msgs);
  });

  it('passes through tool-result parts within the limit', () => {
    const msgs = [makeToolResult('a1', 'short result')];
    const result = capToolResultSize(msgs, 100);
    const part = result[0].parts?.find((p) => p.type === 'tool-result');
    expect(part?.result).toBe('short result');
  });

  it('truncates tool-result strings that exceed the limit', () => {
    const big = 'x'.repeat(200);
    const msgs = [makeToolResult('a1', big)];
    const result = capToolResultSize(msgs, 100);
    const part = result[0].parts?.find((p) => p.type === 'tool-result');
    expect(typeof part?.result).toBe('string');
    expect((part?.result as string).length).toBeLessThan(big.length);
    expect(part?.result).toContain('[truncated:');
  });

  it('does not mutate original messages (pure function)', () => {
    const big = 'y'.repeat(200);
    const original = makeToolResult('a1', big);
    capToolResultSize([original], 100);
    const part = original.parts?.find((p) => p.type === 'tool-result');
    expect(part?.result).toBe(big); // unchanged
  });

  it('only truncates tool-result parts, not text parts', () => {
    const msg: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'text', text: 'x'.repeat(200) },
        { type: 'tool-call', toolCallId: 'tc1', toolName: 'read_page', args: {} },
        { type: 'tool-result', toolCallId: 'tc1', result: 'x'.repeat(200) },
      ],
    };
    const result = capToolResultSize([msg], 100);
    const textPart = result[0].parts?.find((p) => p.type === 'text');
    expect((textPart?.text as string).length).toBe(200); // text untouched
    const toolPart = result[0].parts?.find((p) => p.type === 'tool-result');
    expect((toolPart?.result as string)).toContain('[truncated:');
  });

  it('passes through object results within the limit untouched', () => {
    const msg: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'tool-result', toolCallId: 'tc1', result: { nested: 'object' } },
      ],
    };
    const result = capToolResultSize([msg], 100);
    expect(result[0]).toBe(msg);
  });

  it('caps object results over the limit, keeping their shape and marking them truncated', () => {
    const msg: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [
        {
          type: 'tool-result',
          toolCallId: 'tc1',
          result: { success: true, title: 'Doc', content: 'line\n'.repeat(5_000) },
        },
      ],
    };
    const result = capToolResultSize([msg], 1_000);
    const capped = result[0].parts?.[0].result as Record<string, unknown>;
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(1_000);
    expect(capped.success).toBe(true);
    expect(capped.title).toBe('Doc');
    expect(capped.truncated).toBe(true);
    expect(capped.content).toContain('[truncated:');
  });

  it('caps SDK UIMessage-format object outputs (read_page result in history)', () => {
    const output = {
      success: true,
      pageId: 'p1',
      title: 'Big doc',
      type: 'DOCUMENT',
      content: Array.from({ length: 4_000 }, (_, i) => `${i + 1}→paragraph ${i}`).join('\n'),
    };
    const msg: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [{ type: 'tool-read_page', toolCallId: 'tc1', toolName: 'read_page', output }],
    };
    const result = capToolResultSize([msg]);
    const capped = result[0].parts?.[0].output as Record<string, unknown>;
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(8_000);
    expect(capped.pageId).toBe('p1');
    expect((capped.content as string).startsWith('1→paragraph 0')).toBe(true);
    expect(capped.truncated).toBe(true);
  });

  it('leaves the media bytes of a visual read_page output intact', () => {
    const output = {
      success: true,
      type: 'visual_content_delivered',
      pageId: 'p1',
      title: 'scan.png',
      mimeType: 'image/jpeg',
      imageBase64: 'A'.repeat(100_000),
      message: 'Image delivered',
    };
    const msg: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [{ type: 'tool-read_page', toolCallId: 'tc1', toolName: 'read_page', output }],
    };
    expect(capToolResultSize([msg])[0]).toBe(msg);
  });

  it('truncates SDK UIMessage-format tool outputs (type: tool-{name}, output field)', () => {
    const big = 'x'.repeat(200);
    // SDK UIMessage format: type is 'tool-{name}', output field instead of result
    const msg: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [{ type: 'tool-read_page', toolCallId: 'tc1', toolName: 'read_page', output: big }],
    };
    const result = capToolResultSize([msg], 100);
    const part = result[0].parts?.[0];
    expect(typeof part?.output).toBe('string');
    expect((part?.output as string).length).toBeLessThan(big.length);
    expect(part?.output as string).toContain('[truncated:');
  });

  it('does not truncate SDK UIMessage text parts even when long', () => {
    const big = 'y'.repeat(200);
    const msg: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'text', text: big },
        { type: 'tool-read_page', toolCallId: 'tc1', toolName: 'read_page', output: big },
      ],
    };
    const result = capToolResultSize([msg], 100);
    const textPart = result[0].parts?.[0];
    expect((textPart?.text as string).length).toBe(200); // text untouched
    const toolPart = result[0].parts?.[1];
    expect(toolPart?.output as string).toContain('[truncated:'); // output capped
  });
});
