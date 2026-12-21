import { describe, expect, it } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import { tool, type ModelMessage } from 'ai';
import { z } from 'zod';
import { runReplayTurn, stepContentToParts } from '../../../../../ai-evals/harness/replay-turn';
import { createRecordedExecutor, recordingsFrom, stableJson } from '../hermetic-executor';
import type { ReplaySurface } from '../replay-surface';

const USAGE = {
  inputTokens: { total: 120, noCache: 100, cacheRead: 20, cacheWrite: 0 },
  outputTokens: { total: 30, text: 30, reasoning: 0 },
};

type DoGenerate = MockLanguageModelV3['doGenerate'];

const responses = (...steps: Array<Array<Record<string, unknown>>>) => {
  let i = 0;
  return (async () => {
    const content = steps[Math.min(i, steps.length - 1)];
    i += 1;
    const hasCall = content.some((c) => c.type === 'tool-call');
    return {
      content,
      finishReason: { unified: hasCall ? 'tool-calls' : 'stop', raw: hasCall ? 'tool_calls' : 'stop' },
      usage: USAGE,
      warnings: [],
    };
  }) as unknown as DoGenerate;
};

const surface = (execute: (input: unknown) => unknown): ReplaySurface => ({
  system: 'sys',
  messages: [{ role: 'user', content: 'read p1' }] as ModelMessage[],
  tools: {
    read_page: tool({ description: 'read', inputSchema: z.object({ pageId: z.string() }), execute: async (input) => execute(input) }),
    finish: tool({ description: 'finish', inputSchema: z.object({}), execute: async () => ({ done: true }) }),
  },
  allowedToolNames: ['read_page'],
  provider: 'mock',
  model: 'mock',
  finishToolName: 'finish',
  pauseToolNames: ['ask_user'],
  experimentalContext: { userId: 'u', timezone: null },
});

describe('runReplayTurn', () => {
  it('given a tool call then a reply, should return stored-shape parts, summed usage and latency', async () => {
    let clock = 1000;
    const model = new MockLanguageModelV3({
      doGenerate: responses(
        [{ type: 'tool-call', toolCallId: 'c1', toolName: 'read_page', input: JSON.stringify({ pageId: 'p1' }) }],
        [{ type: 'text', text: 'The page says hi.' }],
      ),
    });
    const result = await runReplayTurn({
      surface: surface(() => ({ content: 'hi' })),
      model,
      maxSteps: 5,
      now: () => (clock += 250),
    });
    expect(result.parts).toEqual([
      { type: 'tool-read_page', toolName: 'read_page', toolCallId: 'c1', input: { pageId: 'p1' }, state: 'output-available', output: { content: 'hi' } },
      { type: 'text', text: 'The page says hi.' },
    ]);
    expect(result.usage).toEqual({ inputTokens: 240, outputTokens: 60, cachedInputTokens: 40 });
    expect(result.steps).toBe(2);
    expect(result.latencyMs).toBe(250);
  });

  it('given a tool that throws, should record an output-error part', async () => {
    const model = new MockLanguageModelV3({
      doGenerate: responses(
        [{ type: 'tool-call', toolCallId: 'c1', toolName: 'read_page', input: JSON.stringify({ pageId: 'p1' }) }],
        [{ type: 'text', text: 'It failed.' }],
      ),
    });
    const result = await runReplayTurn({
      surface: surface(() => {
        throw new Error('Page not found');
      }),
      model,
      maxSteps: 5,
    });
    expect(result.parts[0]).toMatchObject({ state: 'output-error', errorText: 'Page not found' });
  });

  it('given a model that errors, should report the error instead of throwing', async () => {
    const model = new MockLanguageModelV3({
      doGenerate: (async () => {
        throw new Error('rate limited');
      }) as unknown as DoGenerate,
    });
    const result = await runReplayTurn({ surface: surface(() => ({})), model, maxSteps: 2 });
    expect(result.finishReason).toBe('error');
    expect(result.error).toContain('rate limited');
  });
});

describe('stepContentToParts', () => {
  it('should ignore results for calls it never saw', () => {
    expect(stepContentToParts([{ content: [{ type: 'tool-result', toolCallId: 'x', output: 1 }] }])).toEqual([]);
  });
});

describe('recorded executor', () => {
  const recorded = recordingsFrom([
    {
      parts: [
        { type: 'tool-read_page', toolName: 'read_page', input: { pageId: 'p1', lines: true }, state: 'output-available', output: { content: 'v1' } },
        { type: 'tool-execute_tool', toolName: 'execute_tool', input: { tool_name: 'list_agents', parameters: { driveId: 'd1' } }, state: 'output-available', output: { agents: [] } },
        { type: 'tool-replace_lines', toolName: 'replace_lines', input: { pageId: 'p1', startLine: 3 }, state: 'output-error', errorText: 'Document changed since it was read' },
        { type: 'tool-bash', toolName: 'bash', input: { command: 'ls' }, state: 'input-available' },
      ],
    },
  ]);

  it('should resolve execute_tool to the tool it ran and skip calls that never completed', () => {
    expect(recorded.map((r) => r.toolName)).toEqual(['read_page', 'list_agents', 'replace_lines']);
  });

  it('given the same call (any key order), should replay the recorded result', () => {
    const ex = createRecordedExecutor(recorded);
    expect(ex.execute({ toolName: 'read_page', input: { lines: true, pageId: 'p1' } })).toEqual({ content: 'v1' });
    expect(ex.execute({ toolName: 'list_agents', input: { driveId: 'd1' } })).toEqual({ agents: [] });
    expect(ex.stats()).toEqual({ exact: 2, similar: 0, stub: 0 });
  });

  it('given the same call that failed originally, should fail the same way', () => {
    const ex = createRecordedExecutor(recorded);
    expect(() => ex.execute({ toolName: 'replace_lines', input: { pageId: 'p1', startLine: 3 } })).toThrow('Document changed');
  });

  it('given a different call on the same target, should use only a successful recording', () => {
    const ex = createRecordedExecutor(recorded);
    expect(ex.execute({ toolName: 'read_page', input: { pageId: 'p1' } })).toEqual({ content: 'v1' });
    expect(ex.execute({ toolName: 'replace_lines', input: { pageId: 'p1', startLine: 9 } })).toEqual({ success: true });
    expect(ex.stats()).toEqual({ exact: 0, similar: 1, stub: 1 });
  });

  it('given a call on the same command, search query, sheet or title, should match the successful recording', () => {
    const ex = createRecordedExecutor(
      recordingsFrom([
        {
          parts: [
            { type: 'tool-bash', toolName: 'bash', input: { command: 'npm test' }, state: 'output-available', output: { exitCode: 1, stdout: '2 failed' } },
            { type: 'tool-multi_drive_search', toolName: 'multi_drive_search', input: { searchQuery: 'invoices' }, state: 'output-available', output: { results: ['r1'] } },
            { type: 'tool-provision_form_target', toolName: 'provision_form_target', input: { sheetPageId: 's1' }, state: 'output-available', output: { formId: 'f1' } },
            { type: 'tool-create_page', toolName: 'create_page', input: { title: 'Plan', type: 'DOCUMENT' }, state: 'output-available', output: { id: 'p9' } },
          ],
        },
      ]),
    );
    expect(ex.execute({ toolName: 'bash', input: { command: 'npm test', timeout: 600 } })).toEqual({ exitCode: 1, stdout: '2 failed' });
    expect(ex.execute({ toolName: 'multi_drive_search', input: { searchQuery: 'invoices', limit: 5 } })).toEqual({ results: ['r1'] });
    expect(ex.execute({ toolName: 'provision_form_target', input: { sheetPageId: 's1', fields: [] } })).toEqual({ formId: 'f1' });
    expect(ex.execute({ toolName: 'create_page', input: { title: 'Plan', type: 'DOCUMENT', parentId: 'x' } })).toEqual({ id: 'p9' });
    expect(ex.stats()).toEqual({ exact: 0, similar: 4, stub: 0 });
  });

  it('stableJson should ignore key order', () => {
    expect(stableJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(stableJson({ a: [{ c: 2, d: 1 }], b: 1 }));
  });
});
