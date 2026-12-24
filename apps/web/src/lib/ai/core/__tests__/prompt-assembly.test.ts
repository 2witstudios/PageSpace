import { describe, it, expect } from 'vitest';
import type { ModelMessage, ToolResultPart, UIMessage } from 'ai';
import {
  buildVolatileTurnContext,
  appendTurnContextToLastUserMessage,
  withCacheBreakpoints,
  withSystemCacheBreakpoint,
} from '../prompt-assembly';

// ─── buildVolatileTurnContext ─────────────────────────────────────────────────

describe('buildVolatileTurnContext', () => {
  describe('given all three sections are non-empty', () => {
    it('joins them with double newlines', () => {
      const result = buildVolatileTurnContext({
        timestampPrompt: 'TIME',
        mentionPrompt: 'MENTION',
        commandPrompt: 'COMMAND',
      });
      expect(result).toBe('TIME\n\nMENTION\n\nCOMMAND');
    });
  });

  describe('given empty sections', () => {
    it('omits empty fragments', () => {
      expect(
        buildVolatileTurnContext({
          timestampPrompt: 'TIME',
          mentionPrompt: '',
          commandPrompt: '',
        }),
      ).toBe('TIME');
    });

    it('returns empty string when all are empty', () => {
      expect(
        buildVolatileTurnContext({
          timestampPrompt: '',
          mentionPrompt: '',
          commandPrompt: '',
        }),
      ).toBe('');
    });

    it('omits whitespace-only fragments', () => {
      expect(
        buildVolatileTurnContext({
          timestampPrompt: '  ',
          mentionPrompt: 'MENTION',
          commandPrompt: '  \n  ',
        }),
      ).toBe('MENTION');
    });
  });

  describe('given the conversation for the experience check', () => {
    const tool = (n: number) => ({ type: 'tool-read_page', toolCallId: `c${n}`, state: 'output-available', input: {}, output: {} });
    const longTurn = {
      id: 'a1',
      role: 'assistant' as const,
      parts: [...Array.from({ length: 10 }, (_, n) => tool(n)), { type: 'text', text: 'Done.' }],
    } as unknown as UIMessage;
    const user = (id: string) => ({ id, role: 'user' as const, parts: [{ type: 'text' as const, text: 'hi' }] });

    it('renders the nudge last, after the command sections', () => {
      const result = buildVolatileTurnContext({
        timestampPrompt: 'TIME',
        mentionPrompt: '',
        commandPrompt: 'COMMAND',
        experience: { history: [user('u1'), longTurn, user('u2')] },
      });
      expect(result.startsWith('TIME\n\nCOMMAND\n\nEXPERIENCE CHECK')).toBe(true);
    });

    it('adds nothing when the previous turn does not qualify', () => {
      expect(
        buildVolatileTurnContext({ timestampPrompt: 'TIME', mentionPrompt: '', commandPrompt: '', experience: { history: [user('u1')] } }),
      ).toBe('TIME');
    });
  });

  describe('given firstConversationPrompt', () => {
    const base = { timestampPrompt: 'TIME', environmentPrompt: 'ENV', mentionPrompt: 'MENTION', commandPrompt: '' };

    it('places it after the environment and before what this message asked for', () => {
      expect(buildVolatileTurnContext({ ...base, firstConversationPrompt: 'FIRST' })).toBe('TIME\n\nENV\n\nFIRST\n\nMENTION');
    });

    it('drops the experience check, which would interrupt what it teaches', () => {
      const parts = Array.from({ length: 10 }, (_, n) => ({ type: 'tool-read_page', toolCallId: `c${n}`, state: 'output-available', input: {}, output: {} }));
      const history = [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        { id: 'a1', role: 'assistant', parts: [...parts, { type: 'text', text: 'Done.' }] },
        { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      ] as unknown as UIMessage[];
      expect(buildVolatileTurnContext({ ...base, experience: { history } })).toContain('EXPERIENCE CHECK');
      expect(buildVolatileTurnContext({ ...base, experience: { history }, firstConversationPrompt: 'FIRST' })).not.toContain('EXPERIENCE CHECK');
    });
  });

  describe('determinism', () => {
    it('produces identical output for identical inputs', () => {
      const input = {
        timestampPrompt: 'T',
        mentionPrompt: 'M',
        commandPrompt: 'C',
      };
      expect(buildVolatileTurnContext(input)).toBe(buildVolatileTurnContext(input));
    });
  });

  describe('given locationPrompt', () => {
    it('is included between timestamp and mention when present', () => {
      const result = buildVolatileTurnContext({
        timestampPrompt: 'TIME',
        locationPrompt: 'LOCATION',
        mentionPrompt: 'MENTION',
        commandPrompt: 'COMMAND',
      });
      expect(result).toBe('TIME\n\nLOCATION\n\nMENTION\n\nCOMMAND');
    });

    it('is omitted when undefined (backward compatible — optional field)', () => {
      const result = buildVolatileTurnContext({
        timestampPrompt: 'TIME',
        mentionPrompt: 'MENTION',
        commandPrompt: 'COMMAND',
      });
      expect(result).toBe('TIME\n\nMENTION\n\nCOMMAND');
    });

    it('is omitted when empty/whitespace-only', () => {
      const result = buildVolatileTurnContext({
        timestampPrompt: 'TIME',
        locationPrompt: '   ',
        mentionPrompt: 'MENTION',
        commandPrompt: '',
      });
      expect(result).toBe('TIME\n\nMENTION');
    });
  });

  describe('given environmentPrompt', () => {
    it('is included right after location — where the session runs, next to where the user is', () => {
      const result = buildVolatileTurnContext({
        timestampPrompt: 'TIME',
        locationPrompt: 'LOCATION',
        environmentPrompt: 'ENVIRONMENT',
        mentionPrompt: 'MENTION',
        commandPrompt: 'COMMAND',
      });
      expect(result).toBe('TIME\n\nLOCATION\n\nENVIRONMENT\n\nMENTION\n\nCOMMAND');
    });

    it('is omitted when absent or blank (a session started in no environment)', () => {
      const base = { timestampPrompt: 'TIME', mentionPrompt: '', commandPrompt: '' };
      expect(buildVolatileTurnContext(base)).toBe('TIME');
      expect(buildVolatileTurnContext({ ...base, environmentPrompt: '  ' })).toBe('TIME');
    });
  });
});

// ─── appendTurnContextToLastUserMessage ──────────────────────────────────────

describe('appendTurnContextToLastUserMessage', () => {
  const userMsg = (content: string): ModelMessage => ({
    role: 'user',
    content,
  });

  const assistantMsg = (): ModelMessage => ({
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
  });

  describe('given a non-empty turn context', () => {
    it('appends to string-content user message', () => {
      const messages: ModelMessage[] = [userMsg('hello')];
      const result = appendTurnContextToLastUserMessage(messages, 'CONTEXT');
      expect((result[0] as { content: string }).content).toBe('hello\n\nCONTEXT');
    });

    it('appends as a new text part on parts-content user message', () => {
      const messages: ModelMessage[] = [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hello' }],
        },
      ];
      const result = appendTurnContextToLastUserMessage(messages, 'CONTEXT');
      const content = (result[0] as { content: unknown[] }).content as Array<{ type: string; text: string }>;
      expect(content).toHaveLength(2);
      expect(content[1]).toEqual({ type: 'text', text: '\n\nCONTEXT' });
    });

    it('targets the LAST user message in a multi-message array', () => {
      const messages: ModelMessage[] = [
        userMsg('first user'),
        assistantMsg(),
        userMsg('last user'),
      ];
      const result = appendTurnContextToLastUserMessage(messages, 'CONTEXT');
      expect((result[0] as { content: string }).content).toBe('first user'); // unchanged
      expect((result[2] as { content: string }).content).toBe('last user\n\nCONTEXT');
    });

    it('returns unchanged array when no user message exists', () => {
      const messages: ModelMessage[] = [assistantMsg()];
      const result = appendTurnContextToLastUserMessage(messages, 'CONTEXT');
      expect(result).toBe(messages); // same reference
    });
  });

  describe('given an empty turn context', () => {
    it('returns the original array unchanged (same reference)', () => {
      const messages: ModelMessage[] = [userMsg('hello')];
      const result = appendTurnContextToLastUserMessage(messages, '');
      expect(result).toBe(messages);
    });

    it('returns unchanged on whitespace-only context', () => {
      const messages: ModelMessage[] = [userMsg('hello')];
      const result = appendTurnContextToLastUserMessage(messages, '   ');
      expect(result).toBe(messages);
    });
  });

  describe('immutability', () => {
    it('does not mutate the original messages array', () => {
      const original: ModelMessage[] = [userMsg('hello')];
      appendTurnContextToLastUserMessage(original, 'CONTEXT');
      expect((original[0] as { content: string }).content).toBe('hello');
    });

    it('returns a new array reference when modified', () => {
      const messages: ModelMessage[] = [userMsg('hello')];
      const result = appendTurnContextToLastUserMessage(messages, 'CONTEXT');
      expect(result).not.toBe(messages);
    });
  });

  describe('volatile block must not be present before last user message', () => {
    it('only modifies the last user message, not earlier ones', () => {
      const messages: ModelMessage[] = [
        userMsg('turn 1'),
        assistantMsg(),
        userMsg('turn 2'),
        assistantMsg(),
        userMsg('turn 3'),
      ];
      const result = appendTurnContextToLastUserMessage(messages, 'CONTEXT');
      expect((result[0] as { content: string }).content).toBe('turn 1');
      expect((result[2] as { content: string }).content).toBe('turn 2');
      expect((result[4] as { content: string }).content).toBe('turn 3\n\nCONTEXT');
    });
  });
});

// ─── withCacheBreakpoints ────────────────────────────────────────────────────

type MsgWithOptions = ModelMessage & {
  providerOptions?: { openrouter?: { cacheControl?: { type: string } } };
};

function getCache(msg: ModelMessage): { type: string } | undefined {
  return (msg as MsgWithOptions).providerOptions?.openrouter?.cacheControl;
}

const toolResult = (toolCallId: string): ToolResultPart => ({
  type: 'tool-result',
  toolCallId,
  toolName: 'read_page',
  output: { type: 'json', value: { ok: true } },
});

/** One step's tool message: `width` results, as a step of `width` parallel calls delivers them. */
const toolMsg = (width: number): ModelMessage => ({
  role: 'tool',
  content: Array.from({ length: width }, (_, i) => toolResult(`call-${i}`)),
});

/**
 * Where the breakpoints are, in order: `'2'` is message 2 marked as a whole,
 * `'2.4'` is part 4 of message 2. Asserting on the whole list is what catches a
 * breakpoint left behind somewhere it should no longer be.
 */
function breakpointPositions(messages: ModelMessage[]): string[] {
  const isMarked = (target: unknown): boolean =>
    (target as { providerOptions?: { openrouter?: { cacheControl?: unknown } } }).providerOptions
      ?.openrouter?.cacheControl !== undefined;

  return messages.flatMap((message, i) => {
    const parts: unknown[] = Array.isArray(message.content) ? message.content : [];
    return [
      ...(isMarked(message) ? [`${i}`] : []),
      ...parts.flatMap((part, j) => (isMarked(part) ? [`${i}.${j}`] : [])),
    ];
  });
}

describe('withCacheBreakpoints', () => {
  const msg = (role: ModelMessage['role']): ModelMessage => ({ role, content: 'x' } as ModelMessage);

  describe('given a non-empty messages array', () => {
    it('marks the last message with ephemeral cache', () => {
      const messages: ModelMessage[] = [msg('user'), msg('assistant'), msg('user')];
      const result = withCacheBreakpoints(messages, 0);
      expect(getCache(result[2])).toEqual({ type: 'ephemeral' });
    });

    it('marks the stable boundary message when stableBoundaryIndex >= 1', () => {
      const messages: ModelMessage[] = [
        msg('user'),
        msg('assistant'),
        msg('user'),
        msg('assistant'),
        msg('user'),
      ];
      const result = withCacheBreakpoints(messages, 2);
      expect(getCache(result[2])).toEqual({ type: 'ephemeral' });
      expect(getCache(result[4])).toEqual({ type: 'ephemeral' }); // last
    });

    it('does not mark boundary when stableBoundaryIndex is 0', () => {
      const messages: ModelMessage[] = [msg('user'), msg('assistant'), msg('user')];
      const result = withCacheBreakpoints(messages, 0);
      expect(getCache(result[0])).toBeUndefined();
    });

    it('does not mark boundary when stableBoundaryIndex equals last index', () => {
      const messages: ModelMessage[] = [msg('user'), msg('assistant'), msg('user')];
      // boundary = 2 = lastIdx → no separate B mark (already marked as A)
      const result = withCacheBreakpoints(messages, 2);
      expect(getCache(result[2])).toEqual({ type: 'ephemeral' });
      // only one breakpoint added (no duplicate)
      const markedCount = result.filter(m => getCache(m) !== undefined).length;
      expect(markedCount).toBe(1);
    });
  });

  describe('given an empty messages array', () => {
    it('returns empty array unchanged', () => {
      const result = withCacheBreakpoints([], 0);
      expect(result).toHaveLength(0);
    });
  });

  describe('immutability', () => {
    it('does not mutate the original messages array', () => {
      const messages: ModelMessage[] = [msg('user'), msg('assistant')];
      withCacheBreakpoints(messages, 0);
      expect(getCache(messages[1])).toBeUndefined();
    });

    it('returns a new array reference', () => {
      const messages: ModelMessage[] = [msg('user')];
      const result = withCacheBreakpoints(messages, 0);
      expect(result).not.toBe(messages);
    });
  });

  describe('preserves existing providerOptions', () => {
    it('merges with existing openrouter options', () => {
      const msgWithOptions: ModelMessage = {
        role: 'user',
        content: 'x',
        providerOptions: { openrouter: { user: 'u123' } },
      } as ModelMessage;
      const result = withCacheBreakpoints([msgWithOptions], 0);
      const opts = (result[0] as MsgWithOptions).providerOptions?.openrouter;
      expect(opts?.cacheControl).toEqual({ type: 'ephemeral' });
      expect((opts as Record<string, unknown>)?.user).toBe('u123');
    });
  });

  // The provider copies a tool MESSAGE's breakpoint onto every result it carries,
  // and Anthropic rejects a request with more than four. So where a breakpoint
  // sits inside a tool message decides whether a parallel step is accepted at all.
  describe('given a tool message', () => {
    it('marks only its last result, however many it carries', () => {
      const result = withCacheBreakpoints([msg('user'), msg('assistant'), toolMsg(5)], 0);
      expect(breakpointPositions(result)).toEqual(['2.4']);
    });

    it('marks the last RESULT when an approval response follows it', () => {
      const withApproval: ModelMessage = {
        role: 'tool',
        content: [
          toolResult('call-0'),
          toolResult('call-1'),
          { type: 'tool-approval-response', approvalId: 'a1', approved: true },
        ],
      };
      const result = withCacheBreakpoints([msg('user'), withApproval], 0);
      expect(breakpointPositions(result)).toEqual(['1.1']);
    });

    it('falls back to the message when it carries no result at all', () => {
      const approvalOnly: ModelMessage = {
        role: 'tool',
        content: [{ type: 'tool-approval-response', approvalId: 'a1', approved: true }],
      };
      const result = withCacheBreakpoints([msg('user'), approvalOnly], 0);
      expect(breakpointPositions(result)).toEqual(['1']);
    });

    it('marks a tool message at the stable boundary the same way', () => {
      const result = withCacheBreakpoints([msg('user'), toolMsg(3), msg('assistant'), msg('user')], 1);
      expect(breakpointPositions(result)).toEqual(['1.2', '3']);
    });

    it('does not mutate the tool message or its results', () => {
      const tool = toolMsg(3);
      withCacheBreakpoints([msg('user'), tool], 0);
      expect(breakpointPositions([tool])).toEqual([]);
    });

    it('keeps the options a result already carries', () => {
      const tagged: ModelMessage = {
        role: 'tool',
        content: [{ ...toolResult('call-0'), providerOptions: { openrouter: { tag: 't1' } } }],
      };
      const [marked] = withCacheBreakpoints([tagged], 0);
      expect((marked.content[0] as ToolResultPart).providerOptions).toEqual({
        openrouter: { tag: 't1', cacheControl: { type: 'ephemeral' } },
      });
    });
  });

  // An agent loop calls this once for the turn and again before every step, and
  // each step is handed the turn's already-marked messages plus what the loop
  // appended. The breakpoints have to MOVE, not accumulate.
  describe('given messages it has already marked', () => {
    it('moves the last-message breakpoint instead of leaving the old one behind', () => {
      const turnStart = withCacheBreakpoints([msg('user'), msg('assistant'), msg('user')], 0);
      expect(breakpointPositions(turnStart)).toEqual(['2']);

      const nextStep = withCacheBreakpoints([...turnStart, msg('assistant'), toolMsg(4)], 0);
      expect(breakpointPositions(nextStep)).toEqual(['4.3']);
    });

    it('moves it off an earlier tool message too', () => {
      const stepOne = withCacheBreakpoints([msg('user'), msg('assistant'), toolMsg(2)], 0);
      expect(breakpointPositions(stepOne)).toEqual(['2.1']);

      const stepTwo = withCacheBreakpoints([...stepOne, msg('assistant'), toolMsg(3)], 0);
      expect(breakpointPositions(stepTwo)).toEqual(['4.2']);
    });

    it('keeps the stable boundary where it is', () => {
      const turnStart = withCacheBreakpoints([msg('user'), msg('assistant'), msg('user')], 1);
      const nextStep = withCacheBreakpoints([...turnStart, msg('assistant'), toolMsg(6)], 1);
      expect(breakpointPositions(nextStep)).toEqual(['1', '4.5']);
    });

    it('never leaves more than two, whatever the step width or step count', () => {
      let messages: ModelMessage[] = withCacheBreakpoints([msg('user'), msg('assistant'), msg('user')], 1);
      const counts = [1, 3, 4, 5, 12, 40].map((width) => {
        messages = withCacheBreakpoints([...messages, msg('assistant'), toolMsg(width)], 1);
        return breakpointPositions(messages).length;
      });
      expect(counts).toEqual([2, 2, 2, 2, 2, 2]);
    });

    it('leaves a cleared message exactly as it was before it was marked', () => {
      const user = msg('user');
      const turnStart = withCacheBreakpoints([user], 0);
      const nextStep = withCacheBreakpoints([...turnStart, msg('assistant'), toolMsg(1)], 0);
      expect(nextStep[0]).toStrictEqual(user);
    });

    it('clears only the breakpoint, keeping every other provider option', () => {
      const reasoningDetails = [{ type: 'reasoning.text', text: 'thinking', signature: 'sig' }];
      const assistant: ModelMessage = {
        role: 'assistant',
        content: 'x',
        providerOptions: {
          openrouter: { reasoning_details: reasoningDetails, cacheControl: { type: 'ephemeral' } },
          anthropic: { note: 'kept' },
        },
      };
      const [cleared] = withCacheBreakpoints([assistant, msg('user')], 0);
      expect(cleared.providerOptions).toStrictEqual({
        openrouter: { reasoning_details: reasoningDetails },
        anthropic: { note: 'kept' },
      });
    });

    it('keeps other provider namespaces when the breakpoint was the only openrouter option', () => {
      const assistant: ModelMessage = {
        role: 'assistant',
        content: 'x',
        providerOptions: { openrouter: { cacheControl: { type: 'ephemeral' } }, anthropic: { note: 'kept' } },
      };
      const [cleared] = withCacheBreakpoints([assistant, msg('user')], 0);
      expect(cleared.providerOptions).toStrictEqual({ anthropic: { note: 'kept' } });
    });

    it('does not mutate the marked messages it was given', () => {
      const turnStart = withCacheBreakpoints([msg('user'), msg('assistant'), toolMsg(2)], 0);
      withCacheBreakpoints([...turnStart, msg('assistant'), toolMsg(3)], 0);
      expect(breakpointPositions(turnStart)).toEqual(['2.1']);
    });

    it('hands back the same object for every message it does not touch', () => {
      const messages: ModelMessage[] = [msg('user'), msg('assistant'), toolMsg(2), msg('user')];
      const result = withCacheBreakpoints(messages, 0);
      expect(result.slice(0, 3).map((m, i) => m === messages[i])).toEqual([true, true, true]);
    });
  });
});

// ─── withSystemCacheBreakpoint ───────────────────────────────────────────────

describe('withSystemCacheBreakpoint', () => {
  it('wraps the prompt as a system message carrying a breakpoint', () => {
    expect(withSystemCacheBreakpoint('You are PageSpace.')).toStrictEqual({
      role: 'system',
      content: 'You are PageSpace.',
      providerOptions: { openrouter: { cacheControl: { type: 'ephemeral' } } },
    });
  });

  it('leaves the prompt text byte-identical, so the cached prefix is the prompt itself', () => {
    const prompt = '  leading space, trailing newline\n';
    expect(withSystemCacheBreakpoint(prompt).content).toBe(prompt);
  });
});

// ─── Non-persistence assertion ────────────────────────────────────────────────

describe('volatile block persistence guard', () => {
  it('appendTurnContextToLastUserMessage must not return a message with "persisted" in content (sentinel)', () => {
    // This test documents the contract that the volatile block must never be
    // called before DB persistence — it is assembly-time only.
    const messages: ModelMessage[] = [{ role: 'user', content: 'hello' }];
    const result = appendTurnContextToLastUserMessage(messages, 'VOLATILE');
    // result has the volatile block — if persisted, DB would see it.
    // This test asserts the calling convention: result contains the block
    // and MUST be passed only to streamText, never to saveMessageToDatabase.
    const content = (result[0] as { content: string }).content;
    expect(content).toContain('VOLATILE');
    // The original (pre-assembly) message does NOT contain the block
    expect((messages[0] as { content: string }).content).not.toContain('VOLATILE');
  });
});
