import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateText, stepCountIs, type ToolSet, type UIMessage } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import type { SandboxRunDeps } from '@pagespace/lib/services/sandbox/tool-runners';
import { computeFileDiff } from '@pagespace/lib/utils/compact-line-diff';

/**
 * The line diff of a file write or edit is stored for the person's card. It
 * holds the file's OLD text, which nothing stored before, and the model wrote
 * the new text itself. So it must reach no model, by any road a stored or live
 * tool result travels.
 */

const compactions = vi.hoisted(() => [] as unknown[]);
vi.mock('../compaction/compaction-repository', () => ({ getState: vi.fn(async () => null), upsertState: vi.fn(), invalidate: vi.fn() }));
vi.mock('../compaction/compaction-service', () => ({ runCompaction: vi.fn(async (params: unknown) => { compactions.push(params); }) }));

import { createSandboxTools } from '../../tools/sandbox-tools';
import { buildSideQuestionSnapshot } from '../../btw/side-question';
import { adaptToolResultPart } from '../../openai-api/adapt-tool-result-part';
import { serializeMessageRowToMessages } from '../../openai-api/v1-conversations';
import { dispatchRealtimeToolCall } from '../../realtime/tool-dispatch';
import { finishModelRequest, prepareHistoryForModel } from '../context-assembly';
import { extractStructuredContentFromParts } from '../message-utils';
import { buildAssistantPersistencePayloadFromSteps } from '../persistAssistantParts';

const OLD = 'OLD_LINE_NOBODY_STORED';
const ENV = 'a78aoz3je2ycbofz79zgez9q';
const context = { userId: 'u1', accessActor: credentialActor('u1', null) };

const runDeps = (): SandboxRunDeps => ({
  isEnabled: () => true,
  acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx', resumed: false, workspaceId: 'ws-1' }),
  reconnect: async () => ({
    sandboxId: 'sbx',
    spriteInstanceId: null,
    runCommand: async () => ({ exitCode: 0, stdout: Buffer.from(`${OLD}\n`).toString('base64'), stderr: '' }),
    writeFiles: async () => {},
    readFileToBuffer: async () => Buffer.from(`${OLD}\n`),
    createCheckpoint: async () => {},
  }),
  quota: { acquireSlot: () => true, releaseSlot: () => {} },
  buildEnv: () => ({}),
  audit: async () => {},
  now: () => new Date('2026-06-01T00:00:00Z'),
});

const sandboxTools = createSandboxTools({
  gateDiscovery: async () => ({ ok: true }),
  gate: async () => ({ ok: true }),
  listEnvironments: async () => [],
  runDeps,
  resolveContext: async () => ({ userId: 'u1', tenantId: 't1', driveId: 'd1', conversationId: ENV, actorEmail: 'u1@example.com', tier: 'pro' }),
  resolveEnvironment: async ({ ctx, environmentId }) => ({
    ok: true,
    target: { id: environmentId, kind: 'conversation', label: 'sandbox', driveId: 'd1' },
    payer: { driveId: ctx.driveId, ownerId: ctx.userId, tenantId: ctx.tenantId, tier: ctx.tier, gateDriveId: ctx.driveId },
  }),
});
const { writeFile, editFile } = sandboxTools;
const fileTools = { writeFile, editFile } as unknown as ToolSet;

const CALLS = {
  writeFile: { environmentId: ENV, path: 'a.txt', content: 'new\n' },
  editFile: { environmentId: ENV, path: 'a.txt', oldString: 'LINE', newString: 'new' },
};
const NAMES = ['writeFile', 'editFile'] as const;

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

/** One real run: the model calls the tool, then answers. Returns the second prompt and the run's stored parts. */
async function run(name: (typeof NAMES)[number]) {
  let step = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      step += 1;
      return step === 1
        ? { content: [{ type: 'tool-call', toolCallId: 'c1', toolName: name, input: JSON.stringify(CALLS[name]) }], finishReason: { unified: 'tool-calls', raw: undefined }, usage, warnings: [] }
        : { content: [{ type: 'text', text: 'Done' }], finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] };
    },
  });
  const result = await generateText({ model, tools: fileTools, prompt: 'go', stopWhen: stepCountIs(2), experimental_context: context });
  const stored = buildAssistantPersistencePayloadFromSteps('a1', result.steps);
  return { nextStepPrompt: JSON.stringify(model.doGenerateCalls[1].prompt), stored };
}

const user = (id: string, text = 'hi'): UIMessage => ({ id, role: 'user', parts: [{ type: 'text', text }] });

const sent = async (history: UIMessage[], tools: ToolSet) => {
  const prepared = await prepareHistoryForModel({ history, conversationId: 'c', source: 'page', pageId: 'p', model: 'm', provider: 'openrouter', systemPrompt: '', tools, user: { id: 'u1', role: 'user' } } as never);
  return JSON.stringify((await finishModelRequest({ prepared, tools })).modelMessages);
};

beforeEach(() => { compactions.length = 0; });

describe.each(NAMES)('%s: the stored diff', (name) => {
  it('is there for the card', async () => {
    const { stored } = await run(name);
    expect(JSON.stringify(stored.toolResults)).toContain(OLD);
  });

  it('is not in the next step of the same turn', async () => {
    const { nextStepPrompt } = await run(name);
    expect(nextStepPrompt).toContain('"tool-result"');
    expect(nextStepPrompt).not.toContain(OLD);
  });

  it.each([['loaded', fileTools], ['switched off', {} as ToolSet]])('is not in a later turn, a regenerate, or a turn resumed after an approval, with the tool %s', async (_label, tools) => {
    const { stored } = await run(name);
    const reply = stored.uiMessage;
    const approved = { ...reply, id: 'a2', parts: [...reply.parts, { type: 'tool-request_env_approval', toolCallId: 'c2', state: 'output-available', input: {}, output: { status: 'approved' } }] } as UIMessage;
    for (const history of [
      [user('u1'), reply, user('u2')], // the next turn, and a regenerate of its answer (the same history)
      [user('u1'), approved], // resumed: the paused reply is the last row
    ]) {
      const prompt = await sent(history, tools);
      expect(prompt).toContain('"tool-result"');
      expect(prompt).not.toContain(OLD);
    }
  });

  it('is not in what compaction summarizes', async () => {
    const { stored } = await run(name);
    const history = Array.from({ length: 40 }, (_, i) => [user(`u${i}`, 'long '.repeat(2000)), { ...stored.uiMessage, id: `a${i}` }]).flat()
      .map((message, i) => ({ ...message, createdAt: new Date(1_700_000_000_000 + i * 1000) })) as UIMessage[];
    const prepared = await prepareHistoryForModel({ history, conversationId: 'c', source: 'page', pageId: 'p', model: 'm', provider: 'openrouter', systemPrompt: '', tools: fileTools, user: { id: 'u1', role: 'admin' } } as never);
    expect(prepared.scheduleOverflowCompaction({ reportedLimitTokens: 20_000 })).toBe(true);
    const summarized = JSON.stringify(compactions[0]);
    expect(summarized).toContain(`tool-${name}`);
    expect(summarized).not.toContain(OLD);
  });

  it('is not in the text column that session tools, search, memory, dreams and exports read', async () => {
    const { stored } = await run(name);
    expect(await extractStructuredContentFromParts(stored.uiMessage.parts, stored.content)).not.toContain(OLD);
  });

  it.each([
    ['the JSON string a row holds', (results: unknown): unknown => JSON.stringify(results)],
    ['an array', (results: unknown): unknown => results],
  ])('is not in a side question, given results as %s', async (_label, asStored) => {
    const { stored } = await run(name);
    const snapshot = await buildSideQuestionSnapshot({
      conversationId: 'c',
      readMessages: async () => [{ role: 'assistant', content: 'Done', toolResults: asStored(stored.toolResults) }],
      readPlan: async () => null,
    });
    expect(snapshot).toContain('"success":true');
    expect(snapshot).not.toContain(OLD);
  });

  it('is not in what a voice call is told', async () => {
    const outcome = await dispatchRealtimeToolCall(
      { tools: fileTools, isOwnerImago: true, logger: { warn: () => {}, error: () => {} } },
      { name, argumentsJson: JSON.stringify(CALLS[name]), userId: 'u1', callId: 'c1', conversationId: ENV },
      'gpt-realtime-2.1',
    );
    expect(JSON.parse(outcome.output)).toMatchObject({ success: true });
    expect(outcome.output).not.toContain(OLD);
  });

  it('is not in the conversation the API returns, which its client sends back as text', async () => {
    const { stored } = await run(name);
    const messages = serializeMessageRowToMessages({ id: 'a1', role: 'assistant', content: 'Done', toolCalls: null, toolResults: JSON.stringify(stored.toolResults), createdAt: new Date(), isActive: true } as never);
    expect(JSON.stringify(messages)).toContain('success');
    expect(JSON.stringify(messages)).not.toContain(OLD);
  });

  it('is not in the API stream, whose client sends results back as history', async () => {
    const { stored } = await run(name);
    const part = stored.uiMessage.parts.find((p) => p.type === `tool-${name}`) as unknown as { output: unknown };
    const chunk = JSON.stringify(adaptToolResultPart({ toolCallId: 'c1', output: part.output }, 'id', 'm', 0));
    expect(chunk).toContain('tool_result');
    expect(chunk).not.toContain(OLD);
  });
});

it('page edits, whose diff is stored the same way, are not replayed either', async () => {
  const row = { id: 'a1', role: 'assistant', parts: [{ type: 'tool-replace_lines', toolCallId: 'c1', state: 'output-available', input: {}, output: { success: true, title: 'Plan', diff: computeFileDiff(`${OLD}\n`, 'new\n') } }] } as unknown as UIMessage;
  expect(await sent([user('u1'), row, user('u2')], {})).not.toContain(OLD);
  expect(row.parts[0]).toHaveProperty('output.diff');
});

it('a diff that is a tool’s real answer still reaches the model', async () => {
  const row = { id: 'a1', role: 'assistant', parts: [{ type: 'tool-git_diff', toolCallId: 'c1', state: 'output-available', input: {}, output: { success: true, diff: 'diff --git a/x b/x' } }] } as unknown as UIMessage;
  expect(await sent([user('u1'), row, user('u2')], {})).toContain('diff --git');
});
