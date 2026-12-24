import { describe, it, expect } from 'vitest';
import type { UIMessage } from 'ai';
import {
  extractMessageContent,
  extractToolCalls,
  extractToolResults,
  convertDbMessageToUIMessage,
  sanitizeMessagesForModel,
  convertGlobalAssistantMessageToUIMessage,
} from '../message-utils';
import { capToolPartOutputs, PERSISTED_TOOL_OUTPUT_MAX_CHARS } from '../persisted-tool-output';

/** Helper to build a UIMessage with typed parts */
function makeMessage(
  parts: UIMessage['parts'],
  role: 'user' | 'assistant' = 'assistant'
): UIMessage {
  return {
    id: 'test-id',
    role,
    parts,
  };
}

describe('extractMessageContent', () => {
  it('returns empty string when parts is empty', () => {
    const msg = makeMessage([]);
    expect(extractMessageContent(msg)).toBe('');
  });

  it('extracts text from a single text part', () => {
    const msg = makeMessage([{ type: 'text' as const, text: 'Hello world' }]);
    expect(extractMessageContent(msg)).toBe('Hello world');
  });

  it('concatenates multiple text parts', () => {
    const msg = makeMessage([
      { type: 'text' as const, text: 'Hello ' },
      { type: 'text' as const, text: 'world' },
    ]);
    expect(extractMessageContent(msg)).toBe('Hello world');
  });

  it('ignores non-text parts', () => {
    const msg = makeMessage([
      { type: 'text' as const, text: 'content' },
      { type: 'step-start' as const },
    ]);
    expect(extractMessageContent(msg)).toBe('content');
  });

  it('skips whitespace-only text parts', () => {
    const msg = makeMessage([
      { type: 'text' as const, text: 'content' },
      { type: 'text' as const, text: '   ' },
    ]);
    expect(extractMessageContent(msg)).toBe('content');
  });
});

describe('extractToolCalls', () => {
  it('returns empty array when no tool parts', () => {
    const msg = makeMessage([{ type: 'text' as const, text: 'no tools' }]);
    expect(extractToolCalls(msg)).toEqual([]);
  });

  it('returns empty array when parts is missing', () => {
    // @ts-expect-error testing missing parts
    const msg: UIMessage = { id: 'x', role: 'assistant' };
    expect(extractToolCalls(msg)).toEqual([]);
  });
});

describe('extractToolResults', () => {
  it('returns empty array when no tool parts with output', () => {
    const msg = makeMessage([{ type: 'text' as const, text: 'no tools' }]);
    expect(extractToolResults(msg)).toEqual([]);
  });

  it('returns empty array when parts is missing', () => {
    // @ts-expect-error testing missing parts
    const msg: UIMessage = { id: 'x', role: 'assistant' };
    expect(extractToolResults(msg)).toEqual([]);
  });

  it('given an output-error tool part with errorText, should preserve errorText in the extracted result so a refresh can re-render the error', () => {
    const errorPart = {
      type: 'tool-list_pages',
      toolCallId: 'tc1',
      toolName: 'list_pages',
      state: 'output-error',
      input: { driveId: 'd1' },
      errorText: 'drive permission denied',
    } as unknown as UIMessage['parts'][number];
    const msg = makeMessage([errorPart]);

    expect(extractToolResults(msg)).toEqual([
      {
        toolCallId: 'tc1',
        toolName: 'list_pages',
        state: 'output-error',
        output: undefined,
        errorText: 'drive permission denied',
      },
    ]);
  });
});

describe('tool output bounds at persistence (CHAT-6)', () => {
  const bigToolPart = (toolCallId: string, size: number) =>
    ({
      type: 'tool-run_command',
      toolCallId,
      toolName: 'run_command',
      state: 'output-available',
      input: { command: 'cat big.log' },
      output: { exitCode: 0, stdout: 's'.repeat(size) },
    }) as unknown as UIMessage['parts'][number];

  it('extractToolResults caps every output it extracts, so any writer of toolResults is bounded', () => {
    const msg = makeMessage([bigToolPart('tc1', PERSISTED_TOOL_OUTPUT_MAX_CHARS * 3)]);
    const [result] = extractToolResults(msg);
    const output = result.output as Record<string, unknown>;
    expect(JSON.stringify(output).length).toBeLessThanOrEqual(PERSISTED_TOOL_OUTPUT_MAX_CHARS);
    expect(output.truncated).toBe(true);
    expect(output.exitCode).toBe(0);
  });

  it('capToolPartOutputs caps tool part outputs and keeps every other part', () => {
    const text = { type: 'text' as const, text: 't'.repeat(PERSISTED_TOOL_OUTPUT_MAX_CHARS * 2) };
    const msg = makeMessage([text, bigToolPart('tc1', PERSISTED_TOOL_OUTPUT_MAX_CHARS * 3)]);
    const capped = capToolPartOutputs(msg);
    expect(capped.parts[0]).toBe(text);
    const output = (capped.parts[1] as unknown as { output: Record<string, unknown> }).output;
    expect(output.truncated).toBe(true);
    expect(JSON.stringify(output).length).toBeLessThanOrEqual(PERSISTED_TOOL_OUTPUT_MAX_CHARS);
    // The input message is not mutated.
    expect((msg.parts[1] as unknown as { output: { stdout: string } }).output.stdout.length).toBe(PERSISTED_TOOL_OUTPUT_MAX_CHARS * 3);
  });

  it('capToolPartOutputs returns the same message when nothing is over budget', () => {
    const msg = makeMessage([{ type: 'text' as const, text: 'hi' }, bigToolPart('tc1', 100)]);
    expect(capToolPartOutputs(msg)).toBe(msg);
  });
});

describe('convertDbMessageToUIMessage — output-error round-trip', () => {
  it('given a persisted message whose toolResults state is output-error, should reconstruct a tool part with state=output-error and the original errorText', async () => {
    const partsOrder = [{ index: 0, type: 'tool-list_pages', toolCallId: 'tc1' }];
    const dbMessage = {
      id: 'msg-err',
      pageId: 'page-1',
      userId: 'user-1',
      role: 'assistant',
      content: JSON.stringify({
        textParts: [],
        partsOrder,
        originalContent: '',
      }),
      toolCalls: JSON.stringify([
        {
          toolCallId: 'tc1',
          toolName: 'list_pages',
          input: { driveId: 'd1' },
          state: 'output-error',
        },
      ]),
      toolResults: JSON.stringify([
        {
          toolCallId: 'tc1',
          toolName: 'list_pages',
          output: undefined,
          state: 'output-error',
          errorText: 'drive permission denied',
        },
      ]),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      isActive: true,
    };

    const reconstructed = await convertDbMessageToUIMessage(dbMessage);

    expect(reconstructed.parts).toEqual([
      {
        type: 'tool-list_pages',
        toolCallId: 'tc1',
        toolName: 'list_pages',
        input: { driveId: 'd1' },
        state: 'output-error',
        errorText: 'drive permission denied',
      },
    ]);
  });

  it('given a persisted message whose toolResults state is output-available, should reconstruct a tool part with state=output-available (no regression)', async () => {
    const partsOrder = [{ index: 0, type: 'tool-list_pages', toolCallId: 'tc1' }];
    const dbMessage = {
      id: 'msg-ok',
      pageId: 'page-1',
      userId: 'user-1',
      role: 'assistant',
      content: JSON.stringify({ textParts: [], partsOrder, originalContent: '' }),
      toolCalls: JSON.stringify([
        { toolCallId: 'tc1', toolName: 'list_pages', input: { driveId: 'd1' }, state: 'output-available' },
      ]),
      toolResults: JSON.stringify([
        { toolCallId: 'tc1', toolName: 'list_pages', output: { pages: [] }, state: 'output-available' },
      ]),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      isActive: true,
    };

    const reconstructed = await convertDbMessageToUIMessage(dbMessage);

    expect(reconstructed.parts).toEqual([
      {
        type: 'tool-list_pages',
        toolCallId: 'tc1',
        toolName: 'list_pages',
        input: { driveId: 'd1' },
        output: { pages: [] },
        state: 'output-available',
      },
    ]);
  });
});

describe('sanitizeMessagesForModel', () => {
  it('drops system-role messages (system prompt belongs in the system: option)', () => {
    const messages: UIMessage[] = [
      { id: 's1', role: 'system', parts: [{ type: 'text' as const, text: 'You are a helpful assistant' }] },
      makeMessage([{ type: 'text' as const, text: 'Hi' }], 'user'),
      makeMessage([{ type: 'text' as const, text: 'Hello!' }], 'assistant'),
    ];

    const result = sanitizeMessagesForModel(messages);

    expect(result.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(result.some(m => m.role === 'system')).toBe(false);
  });

  it('preserves user/assistant messages while still filtering tool parts without results', () => {
    const messages: UIMessage[] = [
      makeMessage(
        [
          { type: 'text' as const, text: 'done' },
          // tool part lacking output should be dropped
          {
            type: 'tool-list_pages',
            toolCallId: 'tc1',
            input: { driveId: 'd1' },
            state: 'input-available',
          },
        ],
        'assistant'
      ),
    ];

    const result = sanitizeMessagesForModel(messages);

    expect(result).toHaveLength(1);
    expect(result[0].parts).toEqual([{ type: 'text', text: 'done' }]);
  });
});

/**
 * The transport a row was authored over has to survive the trip to the UI, or
 * the mic glyph has nothing to read. `unifiedColumns` already SELECTs
 * `messages.source`; this is the step where it either reaches the renderer or
 * is silently dropped on the floor.
 */
describe('convertDbMessageToUIMessage — the authoring transport', () => {
  const row = (source: string | null, content: string) => ({
    id: 'm1',
    pageId: 'p1',
    userId: 'u1',
    role: 'user',
    content,
    toolCalls: null,
    toolResults: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    isActive: true,
    source,
  });

  it('should carry a spoken turn\'s source through to the UI message', async () => {
    const converted = await convertDbMessageToUIMessage(row('voice', 'what is on this page'));
    expect((converted as { source?: string | null }).source).toBe('voice');
  });

  it('should carry it through the STRUCTURED-content path too', async () => {
    // Two code paths reconstruct a message; a field added to only one of them
    // makes the glyph appear or vanish depending on whether the turn happened
    // to have attachments or tool calls.
    const structured = JSON.stringify({
      textParts: ['what is on this page'],
      partsOrder: [{ index: 0, type: 'text' }],
      originalContent: 'what is on this page',
    });
    const converted = await convertDbMessageToUIMessage(row('voice', structured));
    expect((converted as { source?: string | null }).source).toBe('voice');
  });

  it('should report a typed turn as null rather than undefined', async () => {
    const converted = await convertDbMessageToUIMessage(row(null, 'typed'));
    expect((converted as { source?: string | null }).source).toBeNull();
  });
});

/**
 * Agent Signup Phase 2c: the author's `users.accountType` rides with
 * `userName` to the renderer, which badges an agent author. Both
 * reconstruction paths must carry it.
 */
describe('convertDbMessageToUIMessage — the author account type', () => {
  const row = (content: string, userAccountType: string | null) => ({
    id: 'm1',
    pageId: 'p1',
    userId: 'u1',
    role: 'user',
    content,
    toolCalls: null,
    toolResults: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    isActive: true,
    userName: 'PageSpace Support',
    userAccountType,
  });
  const accountTypeOf = (m: UIMessage) => (m as { userAccountType?: string | null }).userAccountType;

  it('should carry an agent author\'s account type on a plain-text row', async () => {
    expect(accountTypeOf(await convertDbMessageToUIMessage(row('hi', 'agent')))).toBe('agent');
  });

  it('should carry it through the STRUCTURED-content path too', async () => {
    const structured = JSON.stringify({
      textParts: ['hi'],
      partsOrder: [{ index: 0, type: 'text' }],
      originalContent: 'hi',
    });
    expect(accountTypeOf(await convertDbMessageToUIMessage(row(structured, 'agent')))).toBe('agent');
  });

  it('should leave the author name itself unchanged', async () => {
    const converted = await convertDbMessageToUIMessage(row('hi', 'human'));
    expect((converted as { userName?: string | null }).userName).toBe('PageSpace Support');
    expect(accountTypeOf(converted)).toBe('human');
  });

  // Imago tells the viewer's own messages from a collaborator's by this id, never by the name.
  it('should carry the author\'s user id on both paths', async () => {
    const userIdOf = (m: UIMessage) => (m as { userId?: string | null }).userId;
    const structured = JSON.stringify({ textParts: ['hi'], partsOrder: [{ index: 0, type: 'text' }], originalContent: 'hi' });
    expect(userIdOf(await convertDbMessageToUIMessage(row('hi', 'human')))).toBe('u1');
    expect(userIdOf(await convertDbMessageToUIMessage(row(structured, 'human')))).toBe('u1');
  });
});

// The global assistant's history names its author too: Imago calls a message the viewer's own by
// this id, and presumes nothing of a message without one.
describe('convertGlobalAssistantMessageToUIMessage — the author id', () => {
  const row = (content: string): Parameters<typeof convertGlobalAssistantMessageToUIMessage>[0] => ({
    id: 'g1',
    conversationId: 'conv-1',
    userId: 'u1',
    role: 'user',
    content,
    toolCalls: null,
    toolResults: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    isActive: true,
  });
  const userIdOf = (m: UIMessage) => (m as { userId?: string | null }).userId;

  it('should carry the author\'s user id on both paths', async () => {
    const structured = JSON.stringify({ textParts: ['hi'], partsOrder: [{ index: 0, type: 'text' }], originalContent: 'hi' });
    expect(userIdOf(await convertGlobalAssistantMessageToUIMessage(row('hi')))).toBe('u1');
    expect(userIdOf(await convertGlobalAssistantMessageToUIMessage(row(structured)))).toBe('u1');
  });
});

describe('plain-text rows that carry tool columns (no parts envelope)', () => {
  // Rows written with toolCalls/toolResults but raw-text content (the v1
  // chat-completions route) used to read back as text only: the columns were
  // persisted and never served.
  const row = {
    id: 'msg-v1',
    pageId: 'page-1',
    conversationId: 'conv-1',
    userId: null,
    role: 'assistant',
    content: 'Here is the list.',
    toolCalls: JSON.stringify([
      { toolCallId: 'c1', toolName: 'list_pages', input: { driveId: 'd1' }, state: 'output-available' },
      { toolCallId: 'c2', toolName: 'read_page', input: { pageId: 'p1' }, state: 'input-available' },
    ]),
    toolResults: JSON.stringify([
      { toolCallId: 'c1', toolName: 'list_pages', output: { pages: [] }, state: 'output-available' },
    ]),
    createdAt: new Date('2026-01-01T00:00:00Z'),
    isActive: true,
  };

  it('given a page row, serves the text then each tool call that has a result', async () => {
    const message = await convertDbMessageToUIMessage(row);

    expect(message.parts).toEqual([
      { type: 'text', text: 'Here is the list.' },
      { type: 'tool-list_pages', toolCallId: 'c1', toolName: 'list_pages', input: { driveId: 'd1' }, state: 'output-available', output: { pages: [] } },
    ]);
  });

  it('given a global-assistant row, serves the tool parts too', async () => {
    const message = await convertGlobalAssistantMessageToUIMessage(row);

    expect(message.parts.map((p) => p.type)).toEqual(['text', 'tool-list_pages']);
  });

  it('given a plain row with no tool columns, still serves only its text', async () => {
    const message = await convertDbMessageToUIMessage({ ...row, toolCalls: null, toolResults: null });

    expect(message.parts).toEqual([{ type: 'text', text: 'Here is the list.' }]);
  });
});

describe('sanitizeMessagesForModel: a call that could not be written down', () => {
  it('should leave out the line that says so, and keep what was said', () => {
    const spoken = { id: 'a', role: 'user', source: 'voice', parts: [{ type: 'text', text: 'Hi' }] } as UIMessage;
    const note = { id: 'b', role: 'assistant', source: 'voice_unheard', parts: [{ type: 'text', text: '' }] } as UIMessage;
    expect(sanitizeMessagesForModel([spoken, note]).map(({ id }) => id)).toEqual(['a']);
  });
});
