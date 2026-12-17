/**
 * Harness hardening for deferred tool calls (`tool_search` + `execute_tool`).
 *
 * Driven by an audit of 556 real agent conversations: 55% of execute_tool
 * calls were made without the schema loaded, 228 carried empty parameters, and
 * 138 arrived as `{}` — every one failing with a bare "An error occurred.".
 * Agents also nested `tool_name` inside `parameters`, routed `tool_search`
 * through execute_tool, and retried identical failing calls.
 *
 * The rules pinned here: the envelope the provider is told about is honest,
 * an obvious shape mistake is unwrapped rather than failed, an unrecoverable
 * one comes back as an error that says exactly what to send instead, and none
 * of it loosens the allowlist or the target tool's own validation.
 */
import { describe, it } from 'vitest';
import { z } from 'zod';
import {
  asSchema,
  streamText,
  stepCountIs,
  NoSuchToolError,
  InvalidToolInputError,
  type Tool,
  type ToolSet,
} from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { assert } from '@/test/riteway';
import { createExecuteTool } from '../execute-tool';
import { repairDeferredToolCall } from '../execute-tool-envelope';
import { createToolSearchTool } from '../tool-search-tool';

type DoStream = MockLanguageModelV3['doStream'];
type StreamPart =
  Awaited<ReturnType<DoStream>>['stream'] extends ReadableStream<infer Part> ? Part : never;

const calls: unknown[] = [];

const calendarTool: Tool = {
  description: 'List calendar events',
  inputSchema: z.object({ startDate: z.string(), endDate: z.string() }),
  execute: async (args: { startDate: string; endDate: string }) => {
    calls.push(args);
    return { events: [], startDate: args.startDate };
  },
};

const readPageTool: Tool = {
  description: 'Read a page',
  inputSchema: z.object({ pageId: z.string() }),
  execute: async () => ({ content: 'x' }),
};

const deferred: ToolSet = { list_calendar_events: calendarTool };
const toolSearch = createToolSearchTool({ ...deferred, read_page: readPageTool });
const direct: ToolSet = { read_page: readPageTool, tool_search: toolSearch };

const PARAMS = { startDate: '2026-01-01', endDate: '2026-01-31' };

async function run(input: unknown, opts: unknown = {}, t: Tool = createExecuteTool(deferred, { directTools: direct })) {
  return (await t.execute!(input as never, opts as never)) as Record<string, unknown> & { error?: string };
}

describe('execute_tool — the schema the provider is sent', () => {
  it('lets parameters carry the target tool\'s arguments', async () => {
    const schema = (await asSchema(createExecuteTool(deferred).inputSchema).jsonSchema) as {
      required?: string[];
      additionalProperties?: unknown;
      properties: Record<string, { type?: string; additionalProperties?: unknown }>;
    };
    // The SDK's zod conversion stamps `additionalProperties: false` onto EVERY
    // object, including the z.record behind `parameters` — telling the provider
    // that `parameters` may only ever be `{}`. A schema-constrained provider
    // obeys, and the call arrives empty.
    assert({
      given: 'execute_tool\'s input schema as the provider receives it',
      should: 'declare parameters an open object and require both fields',
      actual: {
        parametersOpen: schema.properties.parameters.additionalProperties,
        parametersType: schema.properties.parameters.type,
        toolNameType: schema.properties.tool_name.type,
        required: schema.required,
        topLevelClosed: schema.additionalProperties,
      },
      expected: {
        parametersOpen: true,
        parametersType: 'object',
        toolNameType: 'string',
        required: ['tool_name', 'parameters'],
        topLevelClosed: false,
      },
    });
  });
});

describe('execute_tool — unwrapping obvious shape mistakes', () => {
  const shapes: [string, unknown][] = [
    ['tool_name nested inside parameters with its own parameters', { parameters: { tool_name: 'list_calendar_events', parameters: PARAMS } }],
    ['tool_name nested inside parameters beside the arguments', { parameters: { tool_name: 'list_calendar_events', ...PARAMS } }],
    ['name/arguments aliases', { name: 'list_calendar_events', arguments: PARAMS }],
    ['parameters sent as a JSON string', { tool_name: 'list_calendar_events', parameters: JSON.stringify(PARAMS) }],
    ['arguments flattened beside tool_name', { tool_name: 'list_calendar_events', ...PARAMS }],
    ['the whole envelope double-encoded as a string', JSON.stringify({ tool_name: 'list_calendar_events', parameters: PARAMS })],
  ];

  for (const [given, input] of shapes) {
    it(`runs the tool for ${given}`, async () => {
      calls.length = 0;
      const result = await run(input);
      assert({
        given,
        should: 'run the intended tool with the intended arguments',
        actual: { error: result.error, ran: calls[0] },
        expected: { error: undefined, ran: PARAMS },
      });
    });
  }

  const ambiguous: [string, unknown][] = [
    ['two argument keys with different values', { name: 'list_calendar_events', arguments: PARAMS, params: { startDate: 'x', endDate: 'y' } }],
    ['two name keys with different values', { tool_name: 'list_calendar_events', name: 'other_tool', parameters: PARAMS }],
    ['stray keys beside non-empty parameters', { tool_name: 'list_calendar_events', parameters: PARAMS, startDate: 'other' }],
    ['outer keys around a nested tool_name', { parameters: { tool_name: 'list_calendar_events', parameters: PARAMS }, endDate: 'other' }],
  ];
  for (const [given, input] of ambiguous) {
    it(`refuses ${given}`, async () => {
      calls.length = 0;
      const result = await run(input);
      assert({
        given,
        should: 'refuse before dispatch, naming the ambiguity and the shape',
        actual: {
          ran: calls.length,
          ambiguous: result.error?.includes('ambiguous') ?? false,
          shape: result.error?.includes('execute_tool({"tool_name"') ?? false,
        },
        expected: { ran: 0, ambiguous: true, shape: true },
      });
    });
  }

  it('accepts a duplicated key that agrees with itself', async () => {
    calls.length = 0;
    const result = await run({ tool_name: 'list_calendar_events', name: 'list_calendar_events', parameters: PARAMS });
    assert({
      given: 'tool_name and name naming the same tool',
      should: 'run it',
      actual: { error: result.error, ran: calls[0] },
      expected: { error: undefined, ran: PARAMS },
    });
  });

  it('says what it unwrapped, so the model learns the right shape', async () => {
    const result = await run({ parameters: { tool_name: 'list_calendar_events', parameters: PARAMS } });
    assert({
      given: 'a nested tool_name that was unwrapped',
      should: 'attach a note naming the correct shape',
      actual: typeof result.note === 'string' && result.note.includes('"tool_name"') && result.note.includes('top level'),
      expected: true,
    });
  });

  it('never lets an unwrapped call past the allowlist', async () => {
    calls.length = 0;
    const result = await run(
      { parameters: { tool_name: 'list_calendar_events', parameters: PARAMS } },
      { experimental_context: { enabledTools: ['something_else'] } },
    );
    assert({
      given: 'a nested-shape call for a tool the agent may not run',
      should: 'still be refused as not permitted, and run nothing',
      actual: { notPermitted: result.error?.includes('not permitted'), ran: calls.length },
      expected: { notPermitted: true, ran: 0 },
    });
  });

  it('still validates the unwrapped arguments against the tool\'s own schema', async () => {
    calls.length = 0;
    const result = await run({ name: 'list_calendar_events', arguments: { startDate: 1 } });
    assert({
      given: 'aliased arguments that are themselves invalid',
      should: 'reject them with the invalid-parameters error and run nothing',
      actual: { invalid: result.error?.startsWith('Invalid parameters for "list_calendar_events"'), ran: calls.length },
      expected: { invalid: true, ran: 0 },
    });
  });
});

describe('execute_tool — instructive errors', () => {
  it('an empty call names the exact shape to send', async () => {
    const result = await run({});
    assert({
      given: 'execute_tool called with {}',
      should: 'say no tool_name arrived and show the call shape',
      actual: {
        namesToolName: result.error?.includes('tool_name') ?? false,
        showsShape: result.error?.includes('execute_tool({"tool_name"') ?? false,
      },
      expected: { namesToolName: true, showsShape: true },
    });
  });

  it('a call with keys but no tool name lists the keys it did get', async () => {
    const result = await run({ parameters: { command: 'ls' } });
    assert({
      given: 'parameters with no tool name anywhere',
      should: 'name the keys received and show the call shape',
      actual: {
        listsKeys: result.error?.includes('parameters') ?? false,
        showsShape: result.error?.includes('execute_tool({"tool_name"') ?? false,
      },
      expected: { listsKeys: true, showsShape: true },
    });
  });

  it('empty parameters for a tool with required arguments returns the schema and a ready call', async () => {
    const result = await run({ tool_name: 'list_calendar_events', parameters: {} });
    assert({
      given: 'a schema-less first call with empty parameters',
      should: 'include the schema and a re-send line naming every required key',
      actual: {
        schema: result.error?.includes('Input schema for "list_calendar_events"') ?? false,
        resend: result.error?.includes('Re-send as: execute_tool({"tool_name":"list_calendar_events","parameters":{"startDate":') ?? false,
        endDate: result.error?.includes('"endDate"') ?? false,
      },
      expected: { schema: true, resend: true, endDate: true },
    });
  });

  it('flags an identical retry of a failing call', async () => {
    const t = createExecuteTool(deferred, { directTools: direct });
    const first = await run({ tool_name: 'list_calendar_events', parameters: {} }, {}, t);
    const second = await run({ tool_name: 'list_calendar_events', parameters: {} }, {}, t);
    assert({
      given: 'the same failing call sent twice',
      should: 'warn on the repeat, not on the first',
      actual: {
        firstWarns: first.error?.includes('already failed') ?? false,
        secondWarns: second.error?.includes('already failed') ?? false,
      },
      expected: { firstWarns: false, secondWarns: true },
    });
  });
});

describe('execute_tool — repeat warning keys', () => {
  it('treats calls that differ only past a long shared prefix as different calls', async () => {
    const t = createExecuteTool({
      list_calendar_events: {
        ...calendarTool,
        inputSchema: z.object({ padding: z.string(), startDate: z.string(), endDate: z.string() }),
      },
    });
    const padding = 'x'.repeat(8_100);
    await run({ tool_name: 'list_calendar_events', parameters: { padding, startDate: 1, endDate: 2 } }, {}, t);
    const corrected = await run({ tool_name: 'list_calendar_events', parameters: { padding, startDate: '2026-01-01', endDate: 2 } }, {}, t);
    assert({
      given: 'a second call that corrected an argument after an 8,100-character shared prefix',
      should: 'not be reported as an exact repeat',
      actual: corrected.error?.includes('already failed') ?? false,
      expected: false,
    });
  });
});

describe('execute_tool — tools that are not deferred', () => {
  it('runs tool_search when it is routed through execute_tool, and says how to call it', async () => {
    const result = await run({ tool_name: 'tool_search', parameters: { query: 'select:list_calendar_events' } });
    const tools = result.tools as { name: string }[] | undefined;
    assert({
      given: 'execute_tool({tool_name: "tool_search"})',
      should: 'return tool_search\'s result with a note to call it directly',
      actual: {
        found: tools?.map((t) => t.name),
        note: typeof result.note === 'string' && result.note.includes('tool_search({'),
      },
      expected: { found: ['list_calendar_events'], note: true },
    });
  });

  it('points a directly-callable tool at a direct call instead of "unknown tool"', async () => {
    const result = await run({ tool_name: 'read_page', parameters: { pageId: 'p1' } });
    assert({
      given: 'a core tool sent through execute_tool',
      should: 'say to call it directly, not that it does not exist',
      actual: {
        direct: result.error?.includes('call read_page directly') ?? false,
        unknown: result.error?.includes('Unknown tool') ?? false,
      },
      expected: { direct: true, unknown: false },
    });
  });
});

describe('repairDeferredToolCall', () => {
  const tools: ToolSet = { execute_tool: createExecuteTool(deferred), read_page: readPageTool };
  const base = { type: 'tool-call' as const, toolCallId: 'c1' };
  const repair = (toolName: string, input: string, error: NoSuchToolError | InvalidToolInputError) =>
    repairDeferredToolCall({
      toolCall: { ...base, toolName, input },
      tools,
      error,
      system: undefined,
      messages: [],
      inputSchema: async () => ({}),
    });

  it('turns unparseable execute_tool JSON into a call that explains the escaping mistake', async () => {
    const raw = '{"tool_name": "list_calendar_events", "parameters": {"startDate": "say "hi""}}';
    const repaired = await repair(
      'execute_tool',
      raw,
      new InvalidToolInputError({ toolName: 'execute_tool', toolInput: raw, cause: new Error('bad json') }),
    );
    const result = await run(JSON.parse(repaired!.input), {}, tools.execute_tool);
    assert({
      given: 'execute_tool arguments with an unescaped quote inside a string',
      should: 'come back as an execute_tool error naming JSON, escaping and the guessed tool',
      actual: {
        stillExecuteTool: repaired?.toolName,
        notJson: result.error?.includes('not valid JSON') ?? false,
        escaping: result.error?.includes('\\"') ?? false,
        guessed: result.error?.includes('"list_calendar_events"') ?? false,
      },
      expected: { stillExecuteTool: 'execute_tool', notJson: true, escaping: true, guessed: true },
    });
  });

  it('does not rename a deferred tool called directly', async () => {
    // Renaming the call would leave the part the stream already opened as
    // `tool-list_calendar_events` holding an execute_tool envelope, live and in
    // storage. The SDK's own unavailable-tool error names execute_tool instead.
    const repaired = await repair(
      'list_calendar_events',
      JSON.stringify(PARAMS),
      new NoSuchToolError({ toolName: 'list_calendar_events', availableTools: Object.keys(tools) }),
    );
    assert({
      given: 'a direct call to a tool that is only reachable via execute_tool',
      should: 'decline to repair it',
      actual: repaired,
      expected: null,
    });
  });

  it('keeps different malformed calls distinct for the repeat warning, and identical ones the same', async () => {
    const t = tools.execute_tool;
    const send = async (raw: string) => {
      const repaired = await repair(
        'execute_tool',
        raw,
        new InvalidToolInputError({ toolName: 'execute_tool', toolInput: raw, cause: new Error('bad json') }),
      );
      return run(JSON.parse(repaired!.input), {}, t);
    };
    // Same tool, same parse position, so the same explanation — different arguments.
    const first = await send('{"tool_name":"bash","parameters":{"command":"pwd"}}x');
    const different = await send('{"tool_name":"bash","parameters":{"command":"ls "}}x');
    const identical = await send('{"tool_name":"bash","parameters":{"command":"ls "}}x');
    assert({
      given: 'two malformed calls that differ only in their arguments, then a repeat of the second',
      should: 'warn only on the true repeat, and keep the explanation unchanged',
      actual: {
        sameExplanation: first.error === different.error,
        differentWarns: different.error?.includes('already failed') ?? false,
        identicalWarns: identical.error?.includes('already failed') ?? false,
      },
      expected: { sameExplanation: true, differentWarns: false, identicalWarns: true },
    });
  });

  it('leaves a caller-defined execute_tool alone', async () => {
    // An API caller may supply its own execute_tool (no server execute). Turning
    // its malformed call into a sentinel envelope would hand the caller an
    // "executable" call the model never made.
    const raw = '{"tool_name": "x", "parameters": {"a": "b"c"}}';
    const repaired = await repairDeferredToolCall({
      toolCall: { ...base, toolName: 'execute_tool', input: raw },
      tools: { execute_tool: { description: 'client tool', inputSchema: z.object({}) } },
      error: new InvalidToolInputError({ toolName: 'execute_tool', toolInput: raw, cause: new Error('bad json') }),
      system: undefined,
      messages: [],
      inputSchema: async () => ({}),
    });
    assert({
      given: 'malformed JSON for an execute_tool the server did not create',
      should: 'decline to repair it',
      actual: repaired,
      expected: null,
    });
  });

  it('leaves every other failure to the SDK', async () => {
    const repaired = await repair(
      'not_a_tool',
      '{}',
      new NoSuchToolError({ toolName: 'not_a_tool', availableTools: Object.keys(tools) }),
    );
    assert({
      given: 'a name that is in no registry at all',
      should: 'decline to repair',
      actual: repaired,
      expected: null,
    });
  });

  it('end to end: a malformed call reaches the model as a readable tool result', async () => {
    const raw = '{"tool_name":"list_calendar_events","parameters":{"startDate":"a"b"}}';
    let step = 0;
    const doStream: DoStream = async () => {
      step += 1;
      const id = `call-${step}`;
      return {
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'tool-call', toolCallId: id, toolName: 'execute_tool', input: raw });
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'tool-calls' as const, raw: 'tool_use' },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      };
    };
    const result = streamText({
      model: new MockLanguageModelV3({ doStream }),
      messages: [{ role: 'user', content: 'go' }],
      tools: { execute_tool: createExecuteTool(deferred) },
      experimental_repairToolCall: repairDeferredToolCall,
      stopWhen: [stepCountIs(1)],
    });
    for await (const _part of result.fullStream) void _part;
    const content = await result.content;
    const toolResult = content.find((part) => part.type === 'tool-result') as { output?: { error?: string } } | undefined;
    assert({
      given: 'a provider that emits unparseable execute_tool arguments',
      should: 'hand the model a tool result explaining the JSON mistake, not a redacted tool error',
      actual: {
        hasToolError: content.some((part) => part.type === 'tool-error'),
        explains: toolResult?.output?.error?.includes('not valid JSON') ?? false,
      },
      expected: { hasToolError: false, explains: true },
    });
  });
});
