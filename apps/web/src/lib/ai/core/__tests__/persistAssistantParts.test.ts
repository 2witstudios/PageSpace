import { describe, it, expect } from 'vitest';
import { buildAssistantPersistencePayload, buildAssistantPersistencePayloadFromSteps } from '../persistAssistantParts';
import { PERSISTED_TOOL_OUTPUT_MAX_CHARS } from '../persisted-tool-output';
import type { UIMessagePart } from '../stream-channel-registry';

const textPart = (text: string): UIMessagePart => ({ type: 'text', text });

const toolCallPart = (): UIMessagePart =>
  ({
    type: 'tool-search',
    toolCallId: 'tc-1',
    toolName: 'search',
    input: { q: 'hello' },
    state: 'input-available',
  }) as UIMessagePart;

const toolResultPart = (): UIMessagePart =>
  ({
    type: 'tool-search',
    toolCallId: 'tc-1',
    toolName: 'search',
    input: { q: 'hello' },
    output: { results: [] },
    state: 'output-available',
  }) as UIMessagePart;

describe('buildAssistantPersistencePayload', () => {
  it('text-only parts: extracts content and produces undefined tool fields', () => {
    const parts: UIMessagePart[] = [textPart('Hello'), textPart(' world')];
    const payload = buildAssistantPersistencePayload('msg-1', parts);

    expect(payload.content).toBe('Hello world');
    expect(payload.toolCalls).toBeUndefined();
    expect(payload.toolResults).toBeUndefined();
    expect(payload.uiMessage.id).toBe('msg-1');
    expect(payload.uiMessage.role).toBe('assistant');
    expect(payload.uiMessage.parts).toHaveLength(2);
  });

  it('text + tool parts: extracts content and tool calls/results', () => {
    // extractToolCalls maps ALL tool-invocation parts (both call-only and result parts)
    // extractToolResults filters to just output-available/output-error state parts
    const parts: UIMessagePart[] = [textPart('Here'), toolCallPart(), toolResultPart()];
    const payload = buildAssistantPersistencePayload('msg-2', parts);

    expect(payload.content).toBe('Here');
    expect(payload.toolCalls).toHaveLength(2); // both the call part and the result part
    expect(payload.toolCalls![0].toolCallId).toBe('tc-1');
    expect(payload.toolCalls![0].toolName).toBe('search');
    expect(payload.toolResults).toHaveLength(1); // only the output-available part
    expect(payload.toolResults![0].toolCallId).toBe('tc-1');
    expect(payload.toolResults![0].state).toBe('output-available');
    expect(payload.uiMessage.parts).toHaveLength(3);
  });

  it('empty parts array: returns empty content and undefined tool fields', () => {
    const payload = buildAssistantPersistencePayload('msg-3', []);

    expect(payload.content).toBe('');
    expect(payload.toolCalls).toBeUndefined();
    expect(payload.toolResults).toBeUndefined();
    expect(payload.uiMessage.id).toBe('msg-3');
    expect(payload.uiMessage.parts).toHaveLength(0);
  });

  it('does not mutate the input parts array', () => {
    const parts: UIMessagePart[] = [textPart('immutable')];
    buildAssistantPersistencePayload('msg-4', parts);

    expect(parts).toHaveLength(1);
  });
});

describe('buildAssistantPersistencePayload — tool output bounds (CHAT-6)', () => {
  const readPagePart = (output: unknown, toolCallId = 'tc-big'): UIMessagePart =>
    ({
      type: 'tool-read_page',
      toolCallId,
      toolName: 'read_page',
      input: { pageId: 'p1' },
      output,
      state: 'output-available',
    }) as UIMessagePart;

  const outputOf = (part: unknown) => (part as { output: unknown }).output;

  it('caps a tool output over the per-result budget in the persisted toolResults', () => {
    const output = { success: true, pageId: 'p1', title: 'Huge', content: 'x'.repeat(PERSISTED_TOOL_OUTPUT_MAX_CHARS * 2) };
    const payload = buildAssistantPersistencePayload('msg-cap', [readPagePart(output)]);

    const persisted = payload.toolResults![0].output as Record<string, unknown>;
    expect(JSON.stringify(persisted).length).toBeLessThanOrEqual(PERSISTED_TOOL_OUTPUT_MAX_CHARS);
    expect(persisted.truncated).toBe(true);
    expect(persisted.originalChars).toBe(JSON.stringify(output).length);
    expect(persisted.pageId).toBe('p1');
    expect(persisted.title).toBe('Huge');
  });

  it('caps the uiMessage part too, so the live emit matches what a history read returns', () => {
    const output = { success: true, content: 'y'.repeat(PERSISTED_TOOL_OUTPUT_MAX_CHARS * 2) };
    const payload = buildAssistantPersistencePayload('msg-emit', [readPagePart(output)]);

    expect(outputOf(payload.uiMessage.parts[0])).toEqual(payload.toolResults![0].output);
    expect(JSON.stringify(outputOf(payload.uiMessage.parts[0])).length).toBeLessThanOrEqual(PERSISTED_TOOL_OUTPUT_MAX_CHARS);
  });

  it('caps a string output', () => {
    const payload = buildAssistantPersistencePayload('msg-str', [readPagePart('z'.repeat(PERSISTED_TOOL_OUTPUT_MAX_CHARS * 2))]);
    const persisted = payload.toolResults![0].output as string;
    expect(JSON.stringify(persisted).length).toBeLessThanOrEqual(PERSISTED_TOOL_OUTPUT_MAX_CHARS);
    expect(persisted).toContain('[truncated:');
  });

  it('caps each result on its own budget', () => {
    const big = { content: 'a'.repeat(PERSISTED_TOOL_OUTPUT_MAX_CHARS * 2) };
    const small = { content: 'small' };
    const payload = buildAssistantPersistencePayload('msg-each', [readPagePart(big, 'tc-1'), readPagePart(small, 'tc-2')]);
    expect((payload.toolResults![0].output as Record<string, unknown>).truncated).toBe(true);
    expect(payload.toolResults![1].output).toEqual(small);
  });

  it('leaves an output within budget untouched', () => {
    const output = { success: true, content: 'fits' };
    const payload = buildAssistantPersistencePayload('msg-fit', [readPagePart(output)]);
    expect(payload.toolResults![0].output).toBe(output);
  });

  it('leaves media bytes intact (a visual read_page result is replayed to the model)', () => {
    const output = {
      success: true,
      type: 'visual_content_delivered',
      mimeType: 'image/jpeg',
      imageBase64: 'A'.repeat(PERSISTED_TOOL_OUTPUT_MAX_CHARS * 2),
    };
    const payload = buildAssistantPersistencePayload('msg-media', [readPagePart(output)]);
    expect(payload.toolResults![0].output).toBe(output);
  });

  it('the budget is 256KB', () => {
    expect(PERSISTED_TOOL_OUTPUT_MAX_CHARS).toBe(256 * 1024);
  });
});

describe('buildAssistantPersistencePayloadFromSteps — headless runs keep their tool record', () => {
  const steps = [
    {
      content: [
        { type: 'text', text: 'Looking it up. ' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'read_page', input: { pageId: 'p1' } },
        { type: 'tool-result', toolCallId: 'c1', toolName: 'read_page', input: { pageId: 'p1' }, output: { title: 'T' } },
      ],
    },
    {
      content: [
        { type: 'reasoning', text: 'hidden' },
        { type: 'tool-call', toolCallId: 'c2', toolName: 'create_page', input: {} },
        { type: 'tool-error', toolCallId: 'c2', toolName: 'create_page', input: {}, error: new Error('title is required') },
      ],
    },
    { content: [{ type: 'text', text: 'Done.' }] },
  ];

  it('given generateText steps, persists text and tool parts in the order they happened', () => {
    const payload = buildAssistantPersistencePayloadFromSteps('run-1', steps);

    expect(payload.uiMessage.parts.map((p) => p.type)).toEqual(['text', 'tool-read_page', 'tool-create_page', 'text']);
    expect(payload.content).toBe('Looking it up. Done.');
  });

  it('given a tool result, the part carries output-available and its output', () => {
    const payload = buildAssistantPersistencePayloadFromSteps('run-1', steps);
    const part = payload.uiMessage.parts[1] as { state: string; output: unknown; input: unknown };

    expect(part.state).toBe('output-available');
    expect(part.output).toEqual({ title: 'T' });
    expect(part.input).toEqual({ pageId: 'p1' });
  });

  it('given a tool error, the part carries output-error and the error text', () => {
    const payload = buildAssistantPersistencePayloadFromSteps('run-1', steps);
    const part = payload.uiMessage.parts[2] as { state: string; errorText: string };

    expect(part.state).toBe('output-error');
    expect(part.errorText).toBe('title is required');
  });

  it('given tool calls, fills the toolCalls and toolResults columns once per call', () => {
    const payload = buildAssistantPersistencePayloadFromSteps('run-1', steps);

    expect(payload.toolCalls?.map((c) => c.toolCallId)).toEqual(['c1', 'c2']);
    expect(payload.toolResults?.map((r) => [r.toolCallId, r.state])).toEqual([
      ['c1', 'output-available'],
      ['c2', 'output-error'],
    ]);
  });

  it('given text-only steps, leaves the tool columns undefined', () => {
    const payload = buildAssistantPersistencePayloadFromSteps('run-2', [{ content: [{ type: 'text', text: 'hi' }] }]);

    expect(payload.toolCalls).toBeUndefined();
    expect(payload.toolResults).toBeUndefined();
    expect(payload.content).toBe('hi');
  });

  it('given no steps, yields an empty message', () => {
    const payload = buildAssistantPersistencePayloadFromSteps('run-3', undefined);

    expect(payload.uiMessage.parts).toEqual([]);
    expect(payload.content).toBe('');
  });
});
