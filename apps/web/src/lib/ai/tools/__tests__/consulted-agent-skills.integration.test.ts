// @vitest-environment node
/**
 * #3554: an agent that is consulted loads skills by its OWN settings and the tools it has in
 * that run, never by the calling agent's.
 *
 * Both ways an agent is consulted: `executeAskAgent` and `POST /api/ai/page-agents/consult`.
 *
 * Real: Postgres, the session, Imago provisioning, both entry points, the AI SDK and load_skill.
 * Replaced: the language model, which makes the calls a case gives it and records what it is
 * sent; and, for executeAskAgent, the integration tools, which are how a case hands it load_skill
 * (its built-in tools leave it out) and a consult inside the consult.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { tool, type ToolSet } from 'ai';
import type { MockLanguageModelV3 } from 'ai/test';
import { z } from 'zod';

type CallOptions = Parameters<MockLanguageModelV3['doGenerate']>[0];
type ToolCall = { name: string; input: Record<string, string> };

const model = vi.hoisted(() => ({
  /** The tool calls an agent makes in its first step, by its system prompt. */
  calls: new Map<string, unknown[]>(),
  prompts: [] as unknown[],
  handedTools: {} as Record<string, unknown>,
}));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const { MockLanguageModelV3: Mock } = await import('ai/test');
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  return {
    ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
    createAIProvider: vi.fn(async () => ({
      model: new Mock({
        doGenerate: async ({ prompt }: CallOptions) => {
          model.prompts.push(prompt);
          const system = prompt[0].role === 'system' ? prompt[0].content : '';
          const key = [...model.calls.keys()].find((name) => system.includes(name));
          const calls = (key !== undefined && prompt.at(-1)?.role === 'user' ? model.calls.get(key) : undefined) as ToolCall[] | undefined;
          return calls?.length
            ? {
                content: calls.map((call, index) => ({
                  type: 'tool-call' as const,
                  toolCallId: `${key}-${index}`,
                  toolName: call.name,
                  input: JSON.stringify(call.input),
                })),
                finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
                usage,
                warnings: [],
              }
            : { content: [{ type: 'text' as const, text: 'ok' }], finishReason: { unified: 'stop' as const, raw: 'stop' }, usage, warnings: [] };
        },
      }),
      provider: 'ollama',
      modelName: 'openai/gpt-6-luna',
    })),
  };
});

vi.mock('@/lib/ai/core/integration-tool-resolver', () => ({
  resolvePageAgentIntegrationTools: vi.fn(async () => model.handedTools),
}));

import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { FULL_SKILL_ACCESS } from '@pagespace/lib/commands/skill-access';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { ensureTestDb } from '@/test/ensure-test-db';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
// Before agent-communication-tools: the consult route loads ai-tools, which it sits in a cycle with.
import { POST as consult } from '@/app/api/ai/page-agents/consult/route';
import { executeAskAgent } from '../agent-communication-tools';
import { skillTools } from '../skill-tools';

const ALL_TOOLS = ['load_skill', 'list_pages', 'edit_sheet_cells'];
/** Needs edit_sheet_cells (or another sheet tool). */
const SHEETS = 'spreadsheets';
/** Needs list_pages (or another search tool). */
const FIND = 'find-anything';

let ownerId: string;
let viewerId: string;
let driveId: string;
let imagoId: string;
let ownerToken: string;
let viewerToken: string;

beforeAll(async () => {
  await ensureTestDb();
  const [owner, viewer] = [await factories.createUser(), await factories.createUser()];
  ownerId = owner.id;
  viewerId = viewer.id;
  await db.insert(wallets).values([ownerId, viewerId].map((userId) => ({ userId, monthlyRemainingCents: 100000 })));
  await factories.createDrive(ownerId, { kind: 'HOME', name: 'Home', slug: `home-${createId()}` });
  driveId = (await factories.createDrive(ownerId, { name: 'Acme', slug: `acme-${createId()}` })).id;
  imagoId = (await provisionImagoAgents(ownerId)).agents.imago;
  await factories.createPagePermission(imagoId, viewerId);
  // Settings only someone else's run answers to: an Imago its owner runs has every skill.
  await db.update(pages).set({ enabledTools: ALL_TOOLS, enabledSkills: [FIND], systemPrompt: 'IMAGO' }).where(eq(pages.id, imagoId));
  const session = (userId: string) =>
    sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  [ownerToken, viewerToken] = [await session(ownerId), await session(viewerId)];
}, 60_000);

afterAll(async () => {
  const seeded = [ownerId, viewerId].filter(Boolean);
  if (seeded.length === 0) return;
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

beforeEach(() => {
  model.calls.clear();
  model.prompts.length = 0;
  model.handedTools = {};
});

const loads = (...skills: string[]): ToolCall[] => skills.map((name) => ({ name: 'load_skill', input: { name } }));

async function agentWith(settings: { enabledSkills: string[] | null; enabledTools?: string[] }) {
  const systemPrompt = `AGENT-${createId()}`;
  const page = await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Helper', systemPrompt, enabledTools: ALL_TOOLS, ...settings });
  await factories.createPagePermission(page.id, viewerId);
  return { id: page.id, systemPrompt };
}

/** The skills whose instructions reached a model. */
const loaded = () =>
  [SHEETS, FIND].filter((skill) => JSON.stringify(model.prompts).includes(`<skill_instructions name=\\"${skill}\\">`));

/** A turn of the owner's Imago, in a conversation of its own: outside one it reaches nothing. */
async function imagoTurn() {
  const conversationId = createId();
  expect(await conversationRepository.createConversation(conversationId, ownerId, imagoId)).toBe('created');
  return {
    chatSource: { type: 'page' as const, agentPageId: imagoId, agentTitle: 'Imago' },
    conversationId,
    assistantMessageId: createId(),
    isOwnerImagoTurn: true,
    enabledTools: null,
  };
}

const callerContext = (userId: string, over: Partial<ToolExecutionContext> = {}): ToolExecutionContext => ({
  userId,
  accessActor: credentialActor(userId, null),
  ...over,
});

async function ask(agent: { id: string; systemPrompt: string }, context: ToolExecutionContext) {
  model.handedTools = { ...skillTools, ...model.handedTools };
  if (!model.calls.has(agent.systemPrompt)) model.calls.set(agent.systemPrompt, loads(SHEETS, FIND));
  const result = await executeAskAgent({ agentPath: '/Helper', agentId: agent.id, question: 'Go' }, { experimental_context: context });
  expect(result.success, JSON.stringify(result)).toBe(true);
  return loaded();
}

async function consultRoute(token: string, agent: { id: string; systemPrompt: string }, conversationId?: string) {
  if (!model.calls.has(agent.systemPrompt)) model.calls.set(agent.systemPrompt, loads(SHEETS, FIND));
  const response = await consult(
    new Request('http://localhost/api/ai/page-agents/consult', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ agentId: agent.id, question: 'Go', conversationId }),
    }),
  );
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return { loaded: loaded(), conversationId: body.conversationId as string };
}

vi.setConfig({ testTimeout: 30_000 });

describe('executeAskAgent', () => {
  const noSkills = { settings: { enabledSkills: [], pinnedSkills: [] }, availableTools: ALL_TOOLS };
  const everySkill = { settings: FULL_SKILL_ACCESS, availableTools: ALL_TOOLS };

  it("given an owner's Imago asking, should refuse the skills turned off for the consulted agent", async () => {
    const agent = await agentWith({ enabledSkills: [FIND] });
    const context = callerContext(ownerId, { ...await imagoTurn(), skillAccess: everySkill });
    expect(await ask(agent, context)).toEqual([FIND]);
  });

  it('given a caller with no skills, should load the ones the consulted agent has', async () => {
    const agent = await agentWith({ enabledSkills: null });
    expect(await ask(agent, callerContext(ownerId, { skillAccess: noSkills }))).toEqual([SHEETS, FIND]);
  });

  it('given a caller with no skill access of its own (a channel mention), should still follow the consulted agent', async () => {
    const agent = await agentWith({ enabledSkills: [FIND] });
    expect(await ask(agent, callerContext(ownerId))).toEqual([FIND]);
  });

  it("should judge a skill's tools by those the consulted agent has, not the caller's", async () => {
    const agent = await agentWith({ enabledSkills: null, enabledTools: ['list_pages'] });
    const context = callerContext(ownerId, {
      skillAccess: { settings: FULL_SKILL_ACCESS, availableTools: ['load_skill', 'edit_sheet_cells'] }, enabledTools: ['load_skill', 'edit_sheet_cells'],
    });
    expect(await ask(agent, context)).toEqual([FIND]);
  });

  it.each([
    ['its owner', () => ownerId, [SHEETS, FIND]],
    ['anyone else', () => viewerId, [FIND]],
  ])('given a consulted Imago run by %s, should follow the rule of a page chat', async (_who, userId, expected) => {
    expect(await ask({ id: imagoId, systemPrompt: 'IMAGO' }, callerContext(userId(), { skillAccess: noSkills }))).toEqual(expected);
  });

  it('given a consult inside a consult, should follow the innermost agent, and leave the turn the caller\'s', async () => {
    const inner = await agentWith({ enabledSkills: [SHEETS] });
    const outer = await agentWith({ enabledSkills: [FIND] });
    const seen: ToolExecutionContext[] = [];
    model.handedTools = {
      consult_inner: tool({
        description: 'Consult the inner agent',
        inputSchema: z.object({}),
        execute: async (_input, options) => {
          seen.push(options.experimental_context as ToolExecutionContext);
          await executeAskAgent({ agentPath: '/Inner', agentId: inner.id, question: 'Go' }, options);
          return 'asked';
        },
      }),
      note_context: tool({
        description: 'Note the context',
        inputSchema: z.object({}),
        execute: async (_input, options) => {
          seen.push(options.experimental_context as ToolExecutionContext);
          return 'noted';
        },
      }),
    } satisfies ToolSet;
    model.calls.set(outer.systemPrompt, [{ name: 'consult_inner', input: {} }]);
    model.calls.set(inner.systemPrompt, [...loads(SHEETS, FIND), { name: 'note_context', input: {} }]);
    const turn = await imagoTurn();
    const context = callerContext(ownerId, { ...turn, skillAccess: everySkill });

    expect(await ask(outer, context)).toEqual([SHEETS]);
    expect(seen).toHaveLength(2);
    for (const nested of seen) expect(nested).toMatchObject({ ...turn, userId: ownerId, accessActor: context.accessActor });
    expect(context.skillAccess).toBe(everySkill);
  });
});

describe('POST /api/ai/page-agents/consult', () => {
  it.each([
    ['may edit the agent', () => ownerToken],
    ['may only view it', () => viewerToken],
  ])('given a caller who %s, should refuse the skills turned off for the agent', async (_who, token) => {
    const agent = await agentWith({ enabledSkills: [FIND] });
    expect((await consultRoute(token(), agent)).loaded).toEqual([FIND]);
  });

  it.each([
    ['may edit the agent', () => ownerToken],
    ['may only view it', () => viewerToken],
  ])('given a caller who %s, should refuse a skill the agent has no tools for', async (_who, token) => {
    const agent = await agentWith({ enabledSkills: null, enabledTools: ['load_skill', 'list_pages'] });
    expect((await consultRoute(token(), agent)).loaded).toEqual([FIND]);
  });

  it.each([
    ['its owner', () => ownerToken, [SHEETS, FIND]],
    ['anyone else', () => viewerToken, [FIND]],
  ])('given an Imago consulted by %s, should follow the rule of a page chat', async (_who, token, expected) => {
    expect((await consultRoute(token(), { id: imagoId, systemPrompt: 'IMAGO' })).loaded).toEqual(expected);
  });

  it('should name a lost skill only while it is still turned on for the agent', async () => {
    const agent = await agentWith({ enabledSkills: null });
    const { conversationId } = await consultRoute(viewerToken, agent);
    model.calls.set(agent.systemPrompt, []);
    const lastPrompt = () => JSON.stringify(model.prompts.at(-1));

    await consultRoute(viewerToken, agent, conversationId);
    expect(lastPrompt()).toContain(`\\"${SHEETS}\\", \\"${FIND}\\". Call load_skill again`);

    await db.update(pages).set({ enabledSkills: [FIND] }).where(eq(pages.id, agent.id));
    await consultRoute(viewerToken, agent, conversationId);
    expect(lastPrompt()).toContain('Call load_skill again');
    expect(lastPrompt()).not.toContain(SHEETS);
  });
});
