import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { UIMessage } from 'ai';

// Passthrough sanitize: the seam's step-1 behavior is owned by message-utils'
// own tests; here we isolate the seam logic (summary split, boundary, elision).
vi.mock('@/lib/ai/core/message-utils', () => ({
  sanitizeMessagesForModel: vi.fn((msgs: unknown[]) => msgs),
}));
vi.mock('@/lib/ai/core/compaction/prepare-context', () => ({
  prepareConversationContext: vi.fn(),
}));
// Avoid dragging the full tool registry into the test graph.
vi.mock('@/lib/ai/core/tool-filtering', () => ({
  filterToolsForSandboxTier: vi.fn((tools: unknown) => tools),
  filterToolsForAgentAllowlist: vi.fn((tools: unknown) => tools),
  WRITE_TOOLS: new Set(['create_page', 'replace_lines']),
}));
// convertToModelMessages: identity — returns the messages array unchanged so tests
// can assert on the shape without pulling in the real AI SDK conversion.
vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>();
  return {
    ...actual,
    convertToModelMessages: vi.fn((msgs: unknown) => msgs),
  };
});

import { prepareConversationContext } from '@/lib/ai/core/compaction/prepare-context';
import { prepareHistoryForModel, finishModelRequest, agentLoopPrepareStep, cacheBoundaryFor } from '../context-assembly';

const mockPrepare = vi.mocked(prepareConversationContext);

const BIG_OUTPUT = 'r'.repeat(2000); // above the 1000-char elision floor

function userMsg(id: string, text: string): UIMessage {
  return { id, role: 'user', parts: [{ type: 'text', text }] } as unknown as UIMessage;
}

function assistantReadMsg(id: string): UIMessage {
  return {
    id,
    role: 'assistant',
    parts: [
      {
        type: 'tool-read_page',
        toolCallId: `call-${id}`,
        input: { pageId: 'p1' },
        output: BIG_OUTPUT,
        state: 'output-available',
      },
      { type: 'text', text: `answer ${id}` },
    ],
  } as unknown as UIMessage;
}

function summaryMsg(): UIMessage {
  return {
    role: 'user',
    parts: [
      {
        type: 'text',
        text: '<conversation_summary>\nold turns condensed\n</conversation_summary>\n\nEarlier conversation history has been condensed above.',
      },
    ],
  } as unknown as UIMessage;
}

/** N user/assistant pairs; every assistant turn carries a big elidable read_page output. */
function pairs(n: number): UIMessage[] {
  const out: UIMessage[] = [];
  for (let i = 0; i < n; i++) {
    out.push(userMsg(`u${i}`, `question ${i}`), assistantReadMsg(`a${i}`));
  }
  return out;
}

function toolOutputOf(msg: UIMessage): unknown {
  const part = (msg as unknown as { parts: Array<{ type: string; output?: unknown }> }).parts.find(
    (p) => p.type === 'tool-read_page'
  );
  return part?.output;
}

const baseParams = {
  conversationId: 'conv-1',
  source: 'page' as const,
  pageId: 'page-1',
  summaryState: null,
  model: 'm',
  provider: 'openrouter',
  user: { id: 'u1', role: 'admin' as string | null },
  spend: { kind: 'personal' as const },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrepare.mockImplementation(async ({ messages }) => ({
    messages,
    scheduleCompaction: vi.fn(),
    scheduleOverflowCompaction: vi.fn(),
    pendingCompaction: null,
  }));
});

describe('prepareHistoryForModel — summary detection', () => {
  it('splits a synthetic summary into summaryText and sets stableBoundaryIndex=1', async () => {
    const tail = pairs(2);
    mockPrepare.mockResolvedValueOnce({
      messages: [summaryMsg(), ...tail] as never,
      scheduleCompaction: vi.fn(),
      scheduleOverflowCompaction: vi.fn(),
      pendingCompaction: null,
    });

    const result = await prepareHistoryForModel({ ...baseParams, history: tail });

    expect(result.summaryText).toContain('<conversation_summary>');
    expect(result.stableBoundaryIndex).toBe(1);
    expect(result.messages.map((m) => m.id)).toEqual(tail.map((m) => m.id));
  });

  it('does NOT treat an id-less ordinary first message as a summary (v1 false-positive guard)', async () => {
    const clientMsg = { role: 'user', parts: [{ type: 'text', text: 'hello from v1 client' }] } as unknown as UIMessage;
    mockPrepare.mockResolvedValueOnce({
      messages: [clientMsg, ...pairs(1)] as never,
      scheduleCompaction: vi.fn(),
      scheduleOverflowCompaction: vi.fn(),
      pendingCompaction: null,
    });

    const result = await prepareHistoryForModel({ ...baseParams, history: pairs(1) });

    expect(result.summaryText).toBe('');
    expect(result.stableBoundaryIndex).toBe(0);
    expect(result.messages).toHaveLength(3); // client msg retained as tail
  });
});

describe('prepareHistoryForModel — skill loads lost to compaction', () => {
  function skillLoadMsg(id: string, name: string): UIMessage {
    return {
      id,
      role: 'assistant',
      parts: [
        {
          type: 'tool-load_skill',
          toolCallId: `call-${id}`,
          input: { name },
          output: `<skill_instructions name="${name}">…</skill_instructions>`,
          state: 'output-available',
        },
      ],
    } as unknown as UIMessage;
  }

  it('appends a re-load pointer for skills whose loads were compacted away', async () => {
    const history = [
      userMsg('u0', 'build a sheet'),
      skillLoadMsg('a0', 'spreadsheets'),
      ...pairs(4),
    ];
    // Compaction cut the load_skill turn: summary + tail without it.
    mockPrepare.mockResolvedValue({
      messages: [summaryMsg(), ...pairs(4)] as never,
      scheduleCompaction: vi.fn(),
      scheduleOverflowCompaction: vi.fn(),
      pendingCompaction: null,
    });

    const result = await prepareHistoryForModel({ history, ...baseParams });

    expect(result.summaryText).toContain('"spreadsheets"');
    expect(result.summaryText).toContain('load_skill');
  });

  it('does not append a pointer when the load survives in the tail', async () => {
    const tail = [skillLoadMsg('a9', 'spreadsheets'), ...pairs(2)];
    mockPrepare.mockResolvedValue({
      messages: [summaryMsg(), ...tail] as never,
      scheduleCompaction: vi.fn(),
      scheduleOverflowCompaction: vi.fn(),
      pendingCompaction: null,
    });

    const result = await prepareHistoryForModel({
      history: [userMsg('u0', 'q'), skillLoadMsg('a9', 'spreadsheets'), ...pairs(2)],
      ...baseParams,
    });

    expect(result.summaryText).not.toContain('load_skill');
  });

  // #3539: only a whole, successful load holds a skill's instructions.
  describe.each([
    ['direct', (name: string) => ({ type: 'tool-load_skill', input: { name } })],
    ['through execute_tool', (name: string) => ({ type: 'tool-execute_tool', input: { tool_name: 'load_skill', parameters: { name } } })],
  ])('a load called %s', (_label, call) => {
    const loadMsg = (id: string, output: string) =>
      ({
        id,
        role: 'assistant',
        parts: [{ ...call('spreadsheets'), toolCallId: `call-${id}`, state: 'output-available', output }],
      }) as unknown as UIMessage;
    const loaded = '<skill_instructions name="spreadsheets">\nrules\n</skill_instructions>';
    const failed = 'Loading "spreadsheets" failed unexpectedly. Proceed without it or try again.';
    const summaryTextFor = async (head: UIMessage[], tail: UIMessage[]) => {
      mockPrepare.mockResolvedValue({
        messages: [summaryMsg(), ...tail] as never,
        scheduleCompaction: vi.fn(),
        scheduleOverflowCompaction: vi.fn(),
        pendingCompaction: null,
      });
      return (await prepareHistoryForModel({ history: [userMsg('u0', 'q'), ...head, ...tail], ...baseParams })).summaryText;
    };

    it('is pointed at when it was compacted away and only a failed reload survives', async () => {
      expect(await summaryTextFor([loadMsg('a0', loaded)], [...pairs(1), loadMsg('a9', failed)])).toContain('"spreadsheets"');
    });

    it('is not pointed at when it survives and only a failed reload follows', async () => {
      expect(await summaryTextFor([], [loadMsg('a0', loaded), ...pairs(1), loadMsg('a9', failed)])).not.toContain('load_skill');
    });

    it('is not pointed at when it only ever failed', async () => {
      expect(await summaryTextFor([loadMsg('a0', failed)], pairs(1))).not.toContain('load_skill');
    });

    it.each([
      ['cut to its start', '<skill_instructions name="spreadsheets">\nru\n[truncated: showing 2 of 9000 chars]'],
      ['replaced by a stub', "[Skill instructions removed to fit the model's context window. Call load_skill again.]"],
    ])('is pointed at when what survives was %s', async (_how, left) => {
      mockPrepare.mockResolvedValue({
        messages: [summaryMsg(), loadMsg('a0', left)] as never,
        scheduleCompaction: vi.fn(),
        scheduleOverflowCompaction: vi.fn(),
        pendingCompaction: null,
      });
      const { summaryText } = await prepareHistoryForModel({ history: [userMsg('u0', 'q'), loadMsg('a0', loaded)], ...baseParams });
      expect(summaryText).toContain('"spreadsheets"');
    });
  });

  it('does not touch summaryText when there is no summary', async () => {
    const history = [userMsg('u0', 'q'), skillLoadMsg('a0', 'spreadsheets')];
    const result = await prepareHistoryForModel({ history, ...baseParams });
    expect(result.summaryText).toBe('');
  });
});

describe('prepareHistoryForModel — elision/compaction coincidence', () => {
  it('elides stale outputs on the tail even when a summary exists', async () => {
    // 20 assistant turns: chunkSize=8, keepLastTurns=4 → boundary = floor(20/8)*8 - 4 = 12.
    // Turns 0-11 must be elided; turns 12-19 must remain intact.
    // The summary covers the HEAD — the tail still needs elision.
    const tail = pairs(20);
    mockPrepare.mockResolvedValueOnce({
      messages: [summaryMsg(), ...tail] as never,
      scheduleCompaction: vi.fn(),
      scheduleOverflowCompaction: vi.fn(),
      pendingCompaction: null,
    });

    const result = await prepareHistoryForModel({ ...baseParams, history: tail });

    const assistants = result.messages.filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(20);
    // First 12 assistant turns must be elided
    for (let i = 0; i < 12; i++) {
      expect(toolOutputOf(assistants[i])).toContain('[output elided to save context');
    }
    // Last 8 assistant turns must be intact
    for (let i = 12; i < 20; i++) {
      expect(toolOutputOf(assistants[i])).toBe(BIG_OUTPUT);
    }
  });

  it('applies chunk-aligned elision when no summary exists', async () => {
    // 13 assistant turns, chunkSize 8, keepLastTurns 4 → boundary floor(13/8)*8-4 = 4:
    // assistant turns 0–3 elided, 4+ intact.
    const history = pairs(13);

    const result = await prepareHistoryForModel({ ...baseParams, history });

    const assistants = result.messages.filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(13);
    for (let i = 0; i < 4; i++) {
      expect(toolOutputOf(assistants[i])).toContain('[output elided to save context');
    }
    for (let i = 4; i < 13; i++) {
      expect(toolOutputOf(assistants[i])).toBe(BIG_OUTPUT);
    }
    expect(result.stableBoundaryIndex).toBe(0);
  });

  it('elides nothing for short conversations (below one chunk)', async () => {
    const history = pairs(7); // floor(7/8)*8 = 0 → boundary 0

    const result = await prepareHistoryForModel({ ...baseParams, history });

    for (const m of result.messages.filter((m) => m.role === 'assistant')) {
      expect(toolOutputOf(m)).toBe(BIG_OUTPUT);
    }
  });
});

describe('prepareHistoryForModel — metadata passthrough', () => {
  it('forwards scheduleCompaction, pendingCompaction and scheduleOverflowCompaction from the compaction step', async () => {
    const scheduleCompaction = vi.fn();
    const scheduleOverflowCompaction = vi.fn();
    const pendingCompaction = { conversationId: 'conv-1' } as never;
    mockPrepare.mockResolvedValueOnce({
      messages: pairs(1) as never,
      scheduleCompaction,
      pendingCompaction,
      scheduleOverflowCompaction,
    });

    const result = await prepareHistoryForModel({ ...baseParams, history: pairs(1) });

    expect(result.scheduleCompaction).toBe(scheduleCompaction);
    expect(result.pendingCompaction).toBe(pendingCompaction);
    expect(result.scheduleOverflowCompaction).toBe(scheduleOverflowCompaction);
  });
});

describe('finishModelRequest', () => {
  const tail = [userMsg('u0', 'hello'), assistantReadMsg('a0')];

  it('no summary — returns tail as modelMessages, stableBoundaryIndex=0', async () => {
    const prepared = { summaryText: '', messages: tail, stableBoundaryIndex: 0 };
    const { modelMessages, stableBoundaryIndex } = await finishModelRequest({ prepared, tools: {} as never });

    expect(stableBoundaryIndex).toBe(0);
    // convertToModelMessages is mocked as identity — messages flow through unchanged
    expect(modelMessages).toEqual(tail);
  });

  it('with summary — prepends summary message and stableBoundaryIndex=1', async () => {
    const prepared = {
      summaryText: 'summary text here',
      messages: tail,
      stableBoundaryIndex: 1,
    };
    const { modelMessages, stableBoundaryIndex } = await finishModelRequest({ prepared, tools: {} as never });

    expect(stableBoundaryIndex).toBe(1);
    expect(modelMessages[0]).toEqual({ role: 'user', content: 'summary text here' });
    expect(modelMessages.slice(1)).toEqual(tail);
    expect(modelMessages).toHaveLength(tail.length + 1);
  });

  it('tail override — converts the provided tail instead of prepared.messages', async () => {
    const overrideTail = [userMsg('u99', 'override')] as unknown as Parameters<typeof import('ai').convertToModelMessages>[0];
    const prepared = { summaryText: '', messages: tail, stableBoundaryIndex: 0 };
    const { modelMessages } = await finishModelRequest({ prepared, tail: overrideTail, tools: {} as never });

    expect(modelMessages).toEqual(overrideTail);
  });

  it('tools identity — the tools param is passed through to convertToModelMessages', async () => {
    const { convertToModelMessages } = await import('ai');
    const mockConvert = vi.mocked(convertToModelMessages);
    const myTools = { tool_a: {} } as never;
    const prepared = { summaryText: '', messages: tail, stableBoundaryIndex: 0 };

    await finishModelRequest({ prepared, tools: myTools });

    expect(mockConvert).toHaveBeenCalledWith(
      expect.anything(),
      { tools: myTools }
    );
  });

  it('drops an assistant row with nothing the model can read (CHAT-7)', async () => {
    // A turn that failed with no content — a context overflow that recovery could not fix —
    // persists a row holding only its data-turn-error part; conversion leaves it as an empty
    // assistant message, and providers refuse an empty assistant turn. Kept, it would make the
    // conversation's NEXT turn fail too.
    const converted = [
      { role: 'user', content: [{ type: 'text', text: 'too long' }] },
      { role: 'assistant', content: [] },
      { role: 'assistant', content: [{ type: 'text', text: '   ' }] },
      { role: 'user', content: [{ type: 'text', text: 'new conversation please' }] },
    ] as unknown as Parameters<typeof import('ai').convertToModelMessages>[0];
    const prepared = { summaryText: '', messages: tail, stableBoundaryIndex: 0 };

    const { modelMessages } = await finishModelRequest({ prepared, tail: converted, tools: {} as never });

    expect(modelMessages.map((m) => m.role)).toEqual(['user', 'user']);
  });

  it('empty tools — convertToModelMessages called with { tools: {} }', async () => {
    const { convertToModelMessages } = await import('ai');
    const mockConvert = vi.mocked(convertToModelMessages);
    mockConvert.mockClear();
    const prepared = { summaryText: '', messages: tail, stableBoundaryIndex: 0 };

    await finishModelRequest({ prepared, tools: {} as never });

    expect(mockConvert).toHaveBeenCalledWith(expect.anything(), { tools: {} });
  });
});

describe('agentLoopPrepareStep', () => {
  const oversized = 'x'.repeat(60_000);

  /** Two executed steps, the older one carrying an oversized argument payload. */
  const twoSteps = () =>
    [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'old', toolName: 'execute_tool', input: { blob: oversized } },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'old',
            toolName: 'execute_tool',
            output: { type: 'json', value: { ok: true } },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'new', toolName: 'execute_tool', input: { blob: oversized } },
        ],
      },
    ] as Parameters<ReturnType<typeof agentLoopPrepareStep>>[0]['messages'];

  it('caps the turn\'s own oversized payloads', () => {
    const { messages } = agentLoopPrepareStep(0)({ messages: twoSteps() });
    const inputs = messages
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.content as { type: string; input?: unknown }[])
      .filter((p) => p.type === 'tool-call')
      .map((p) => JSON.stringify(p.input));

    expect(
      [inputs[0].includes('__payload_elided'), inputs[1].includes(oversized)],
      'the executed step is stubbed and the newest call is kept whole',
    ).toEqual([true, true]);
  });

  it('marks a cache breakpoint on the last message', () => {
    const { messages } = agentLoopPrepareStep(0)({ messages: twoSteps() });
    const last = messages[messages.length - 1] as { providerOptions?: Record<string, unknown> };

    expect(last.providerOptions?.openrouter, 'breakpoint A lands on the final message').toBeDefined();
  });

  it('caps BEFORE marking, so the breakpoint covers the bytes actually sent', () => {
    // The ordering is the whole reason this composition is shared rather than
    // written out per call site. Marking first would put the breakpoint on bytes
    // the cap then rewrites, so the cached prefix would never match what is sent.
    // Assert it structurally: the marked message is the capped array's own object.
    const prepared = agentLoopPrepareStep(0)({ messages: twoSteps() });
    const marked = prepared.messages[prepared.messages.length - 1] as {
      providerOptions?: unknown;
      content: { input?: unknown }[];
    };

    expect(
      {
        marked: marked.providerOptions !== undefined,
        newestStillWhole: JSON.stringify(marked.content[0].input).includes(oversized),
      },
      'the same message carries both the breakpoint and the post-cap payload',
    ).toEqual({ marked: true, newestStillWhole: true });
  });
});

describe('agentLoopPrepareStep — context overflow budget (CHAT-7)', () => {
  const big = 'y'.repeat(20_000); // ~5,000 tokens: under the 24k per-payload cap

  const longTurn = () =>
    [
      { role: 'user', content: 'go' },
      ...[1, 2, 3, 4].flatMap((n) => [
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: `c${n}`, toolName: 'read_page', input: { pageId: `p${n}` } }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: `c${n}`, toolName: 'read_page', output: { type: 'text', value: big } }] },
      ]),
    ] as Parameters<ReturnType<typeof agentLoopPrepareStep>>[0]['messages'];

  const resultValues = (messages: Array<{ role: string; content: unknown }>) =>
    messages
      .filter((m) => m.role === 'tool')
      .map((m) => String((m.content as Array<{ output: { value: unknown } }>)[0].output.value).slice(0, 10));

  it('leaves every step whole without a budget', () => {
    const { messages } = agentLoopPrepareStep(0)({ messages: longTurn() });
    expect(resultValues(messages), 'payloads under the per-step cap are untouched').toEqual(['yyyyyyyyyy', 'yyyyyyyyyy', 'yyyyyyyyyy', 'yyyyyyyyyy']);
  });

  it('cuts every step of a recovered call to the budget, oldest first', () => {
    const { messages } = agentLoopPrepareStep(0, { contextBudgetTokens: 8_000 })({ messages: longTurn() });
    const values = resultValues(messages);
    expect(
      { oldestStubbed: !values[0].startsWith('y'), newestWhole: values.at(-1), firstRole: messages[0].role },
      'the oldest results give way and the newest step stays whole',
    ).toEqual({ oldestStubbed: true, newestWhole: 'yyyyyyyyyy', firstRole: 'user' });
  });
});

describe('agentLoopPrepareStep — cache breakpoint B on a recovered call (CHAT-7)', () => {
  const turn = () =>
    [
      { role: 'user', content: 'summary' },
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: 'more' },
    ] as Parameters<ReturnType<typeof agentLoopPrepareStep>>[0]['messages'];
  const marked = (messages: Array<{ providerOptions?: unknown }>) => messages.map((m) => m.providerOptions !== undefined);

  it('marks the stable boundary normally, and not when the call is cut to a budget', () => {
    const normal = agentLoopPrepareStep(1)({ messages: turn() }).messages;
    const recovered = agentLoopPrepareStep(1, { contextBudgetTokens: 100_000 })({ messages: turn() }).messages;
    expect(
      { normal: marked(normal), recovered: marked(recovered) },
      'a cut can move what sits at the boundary index, so B is skipped there',
    ).toEqual({ normal: [false, true, false, true], recovered: [false, false, false, true] });
  });
});

describe('cacheBoundaryFor', () => {
  it('keeps the stable boundary for an ordinary call and drops it for one cut to a budget', () => {
    expect([cacheBoundaryFor(1), cacheBoundaryFor(1, {}), cacheBoundaryFor(1, { contextBudgetTokens: 5_000 })]).toEqual([1, 1, 0]);
  });
});

