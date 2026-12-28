// @vitest-environment node
/**
 * #3563: one rule for the skills of a page agent, whatever starts it: the agent's own settings, the tools it has in that
 * run, and every skill only for a person's own Imago run by that person.
 *
 * Here: workflows and their steps, the completions API, and channel mentions with their slash commands. A consult has
 * its own file (consulted-agent-skills.integration.test.ts).
 *
 * Real: Postgres, Imago provisioning, API keys, the entry points, the AI SDK and load_skill. Replaced: the language
 * model, which loads the skills a case names and records what it is sent, the reply's credit hold, usage billing and
 * realtime broadcasts.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import type { MockLanguageModelV3 } from 'ai/test';

type CallOptions = Parameters<MockLanguageModelV3['doGenerate']>[0];

const model = vi.hoisted(() => ({ loads: [] as string[], prompts: [] as string[] }));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const { MockLanguageModelV3: Mock } = await import('ai/test');
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
  /** The first step loads the skills; the next one answers. */
  const callsFor = ({ prompt }: CallOptions) => {
    model.prompts.push(JSON.stringify(prompt));
    return prompt.at(-1)?.role === 'user'
      ? model.loads.map((name, index) => ({
          type: 'tool-call' as const, toolCallId: `load-${index}-${name}`, toolName: 'load_skill', input: JSON.stringify({ name }),
        }))
      : [];
  };
  const finish = (called: boolean) => (called ? { unified: 'tool-calls' as const, raw: 'tool_calls' } : { unified: 'stop' as const, raw: 'stop' });
  return {
    ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
    createAIProvider: vi.fn(async () => ({
      provider: 'ollama',
      modelName: 'openai/gpt-6-luna',
      model: new Mock({
        doGenerate: async (options: CallOptions) => {
          const calls = callsFor(options);
          return { content: calls.length ? calls : [{ type: 'text' as const, text: 'done' }], finishReason: finish(calls.length > 0), usage, warnings: [] };
        },
        doStream: async (options: CallOptions) => {
          const calls = callsFor(options);
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                for (const call of calls) controller.enqueue(call);
                if (calls.length === 0) {
                  controller.enqueue({ type: 'text-start', id: 't' });
                  controller.enqueue({ type: 'text-delta', id: 't', delta: 'done' });
                  controller.enqueue({ type: 'text-end', id: 't' });
                }
                controller.enqueue({ type: 'finish', finishReason: finish(calls.length > 0), usage });
                controller.close();
              },
            }),
          };
        },
      }),
    })),
  };
});
vi.mock('@/lib/channels/mention-credit-gate', () => ({
  acquireMentionCreditHold: vi.fn(async () => ({ allowed: true, creditSpend: { spend: { kind: 'personal' } }, release: () => {} })),
}));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/ai-monitoring')>()),
  AIMonitoring: { trackUsage: vi.fn(async () => {}) },
}));
vi.mock('@/lib/websocket', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(Object.entries(actual).map(([name, value]) =>
    [name, typeof value === 'function' && name.startsWith('broadcast') ? vi.fn(async () => {}) : value]));
});

import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { creditHolds } from '@pagespace/db/schema/credits';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { wallets } from '@pagespace/db/schema/wallets';
import { workflows, type WorkflowStep } from '@pagespace/db/schema/workflows';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { hashToken } from '@pagespace/lib/auth/token-utils';
import { automationSpend } from '@pagespace/lib/billing/spend-target';
import { builtinCommandId } from '@pagespace/lib/commands/command-core';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { sessionRepository } from '@/lib/repositories/session-repository';
import { ensureTestDb } from '@/test/ensure-test-db';
// The tool registry and the workflow executor import each other; load the registry first, as the app's agent routes do.
import '@/lib/ai/core/ai-tools';
import { executeWorkflow } from '@/lib/workflows/workflow-executor';
import { POST as complete } from '@/app/api/v1/chat/completions/route';
import { triggerMentionedAgentResponses } from '@/lib/channels/agent-mention-responder';

const ALL_TOOLS = ['load_skill', 'list_pages', 'edit_sheet_cells', 'send_channel_message'];
/** Needs edit_sheet_cells (or another sheet tool). */
const SHEETS = 'spreadsheets';
/** Needs list_pages (or another search tool). */
const FIND = 'find-anything';
/** Needs spawn_session (or another session tool), which no workflow run has. */
const HANDOFF = 'agent-handoff';
/** Needs bash (or spawn_shell), which an agent with its sandbox off does not have. */
const SANDBOX = 'sandbox-environment';

let ownerId: string;
let otherId: string;
let homeId: string;
let driveId: string;
let imagoId: string;

beforeAll(async () => {
  await ensureTestDb();
  [ownerId, otherId] = [(await factories.createUser()).id, (await factories.createUser()).id];
  await db.insert(wallets).values([ownerId, otherId].map((userId) => ({ userId, monthlyRemainingCents: 100000 })));
  homeId = (await factories.createDrive(ownerId, { kind: 'HOME', name: 'Home', slug: `home-${createId()}` })).id;
  driveId = (await factories.createDrive(ownerId, { name: 'Acme', slug: `acme-${createId()}` })).id;
  await factories.createDriveMember(driveId, otherId, { role: 'ADMIN' });
  imagoId = (await provisionImagoAgents(ownerId)).agents.imago;
  await factories.createPagePermission(imagoId, otherId, { canEdit: true });
  // Settings only someone else's run answers to: an Imago its owner runs has every skill.
  await db.update(pages).set({ enabledTools: ALL_TOOLS, enabledSkills: [FIND] }).where(eq(pages.id, imagoId));
}, 60_000);

afterAll(async () => {
  const seeded = [ownerId, otherId].filter(Boolean);
  if (seeded.length === 0) return;
  await deleteDrives(inArray(drives.ownerId, seeded));
  // Tried again when an activity entry still being written in the background deadlocks with it.
  await vi.waitFor(async () => { await db.delete(users).where(inArray(users.id, seeded)); }, { timeout: 5_000 });
});

beforeEach(async () => {
  // Billing is faked, so nothing gives back the credits a completion reserved.
  await db.delete(creditHolds).where(inArray(creditHolds.userId, [ownerId, otherId]));
  model.loads = [SHEETS, FIND];
  model.prompts.length = 0;
});

const agentWith = (settings: { enabledSkills: string[] | null; enabledTools?: string[]; toolExposureMode?: 'upfront' | 'search' }) =>
  factories.createPage(driveId, { type: 'AI_CHAT', title: 'Helper', enabledTools: ALL_TOOLS, ...settings });

/** The skills whose instructions load_skill gave a model. */
const loaded = () => [SHEETS, FIND, HANDOFF, SANDBOX].filter((skill) => model.prompts.some((prompt) => prompt.includes(`<skill_instructions name=\\"${skill}\\">`)));

vi.setConfig({ testTimeout: 30_000 });

describe('a workflow', () => {
  async function run(agentPageId: string, over: { steps?: WorkflowStep[]; pressedBy?: string; inDrive?: string } = {}) {
    const [row] = await db.insert(workflows).values({
      driveId: over.inDrive ?? driveId, createdBy: ownerId, name: 'Digest', agentPageId, prompt: 'Go', timezone: 'UTC', steps: over.steps ?? null,
    }).returning();
    const result = await executeWorkflow({
      workflowId: row.id, workflowName: row.name, driveId: row.driveId, createdBy: ownerId, agentPageId, prompt: row.prompt, steps: row.steps,
      contextPageIds: [], instructionPageId: null, timezone: 'UTC',
      ...(over.pressedBy
        ? { actingActor: credentialActor(over.pressedBy, null), source: { table: 'manual' as const, id: null, triggerAt: null } }
        : { source: { table: 'cron' as const, id: null, triggerAt: new Date() } }),
    }, { creditSpend: { spend: automationSpend(row.driveId), walletId: 'test-wallet' } });
    expect(result.error).toBeUndefined();
    return loaded();
  }

  it('should refuse the skills turned off for its agent', async () => {
    expect(await run((await agentWith({ enabledSkills: [FIND] })).id)).toEqual([FIND]);
  });

  it('should refuse a skill the agent has no tools for in this run', async () => {
    model.loads = [SHEETS, FIND, HANDOFF];
    // Every workflow run takes spawn_session away, though the agent's settings list it.
    const agent = await agentWith({ enabledSkills: null, enabledTools: ['load_skill', 'list_pages', 'spawn_session'] });
    expect(await run(agent.id)).toEqual([FIND]);
  });

  it("should follow each step's own agent", async () => {
    const [sheets, find] = [await agentWith({ enabledSkills: [SHEETS] }), await agentWith({ enabledSkills: null, enabledTools: ['load_skill', 'list_pages'] })];
    const step = (agentPageId: string): WorkflowStep => ({ kind: 'ai', prompt: 'Go', agentPageId });

    expect(await run(sheets.id, { steps: [step(sheets.id)] })).toEqual([SHEETS]);
    model.prompts.length = 0;
    expect(await run(sheets.id, { steps: [step(find.id)] })).toEqual([FIND]);
  });

  it.each([
    ['on schedule for its owner', undefined, [SHEETS, FIND]],
    ['by its owner', () => ownerId, [SHEETS, FIND]],
    ['by anyone else', () => otherId, [FIND]],
  ])('given an Imago run %s, should follow the rule of a page chat', async (_who, pressedBy, expected) => {
    expect(await run(imagoId, { inDrive: homeId, pressedBy: pressedBy?.() })).toEqual(expected);
  });
});

describe('the completions API', () => {
  async function keyOf(userId: string, scope: string[] = []) {
    const token = `mcp_${randomBytes(24).toString('hex')}`;
    await sessionRepository.createMcpTokenWithDriveScopes({
      userId, tokenHash: hashToken(token), tokenPrefix: token.slice(0, 12), name: 'agent-run-skills',
      isScoped: scope.length > 0, drives: scope.map((id) => ({ id, role: null })),
    });
    return token;
  }

  async function ask(token: string, agentId: string, over: Record<string, unknown> = {}) {
    const response = await complete(new Request('http://localhost/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: `ps-agent://${agentId}`, messages: [{ role: 'user', content: 'Go' }], ...over }),
    }));
    const body = await response.text();
    return { status: response.status, body, loaded: loaded() };
  }

  it('should refuse the skills turned off for the agent', async () => {
    const answer = await ask(await keyOf(ownerId), (await agentWith({ enabledSkills: [FIND] })).id);
    expect(answer, answer.body).toMatchObject({ status: 200, loaded: [FIND] });
  });

  it('should refuse a skill whose tools this run took away', async () => {
    model.loads = [SHEETS, FIND, SANDBOX];
    // The agent's sandbox is off, though its settings list bash.
    const agent = await agentWith({ enabledSkills: null, enabledTools: ['load_skill', 'list_pages', 'bash'] });
    expect(await ask(await keyOf(ownerId), agent.id)).toMatchObject({ status: 200, loaded: [FIND] });
  });

  it('should count a tool the agent reaches through tool_search', async () => {
    const agent = await agentWith({ enabledSkills: null, toolExposureMode: 'search' });
    expect(await ask(await keyOf(ownerId), agent.id)).toMatchObject({ status: 200, loaded: [SHEETS, FIND] });
  });

  it("should not take a caller's own tool for the agent's", async () => {
    const agent = await agentWith({ enabledSkills: null, enabledTools: ['load_skill', 'list_pages'] });
    const tools = [{ type: 'function', function: { name: 'edit_sheet_cells', parameters: { type: 'object', properties: {} } } }];
    expect(await ask(await keyOf(ownerId, [driveId]), agent.id, { tools })).toMatchObject({ status: 200, loaded: [FIND] });
  });

  it("given a caller's tool named like one the agent reaches through tool_search, should still count the agent's", async () => {
    const agent = await agentWith({ enabledSkills: null, toolExposureMode: 'search' });
    const tools = [{ type: 'function', function: { name: 'edit_sheet_cells', parameters: { type: 'object', properties: {} } } }];
    expect(await ask(await keyOf(ownerId), agent.id, { tools })).toMatchObject({ status: 200, loaded: [SHEETS, FIND] });
  });

  it.each([
    ['its owner', () => ownerId, [SHEETS, FIND]],
    ['anyone else', () => otherId, [FIND]],
  ])('given an Imago run by %s, should follow the rule of a page chat', async (_who, userId, expected) => {
    expect(await ask(await keyOf(userId()), imagoId)).toMatchObject({ status: 200, loaded: expected });
  });

  it("given a key limited to drives, should not run its owner's Imago", async () => {
    expect(await ask(await keyOf(ownerId, [homeId]), imagoId)).toMatchObject({ status: 403, loaded: [] });
    expect(model.prompts).toEqual([]);
  });
});

describe('a slash command in a channel mention', () => {
  const chip = (skill: string) => `/[${skill}](${builtinCommandId(skill)}:command)`;

  /** The commands whose instructions reached the agent mentioned with both of them. */
  async function mention(agentId: string, senderId: string, senderLimitedToDrives = false) {
    model.loads = [];
    const channel = await factories.createPage(driveId, { title: 'General', type: 'CHANNEL', content: '' });
    // The conversation of an earlier mention: Imago acts only inside a chat its person has with it.
    const conversationId = `channel:${channel.id}:agent:${agentId}:user:${senderId}`;
    expect(await conversationRepository.createConversation(conversationId, senderId, agentId)).toBe('created');
    await triggerMentionedAgentResponses({
      sender: credentialActor(senderId, null), senderLimitedToDrives, channelId: channel.id, channelTitle: 'General', sourceMessageId: createId(),
      content: `@[Helper](${agentId}:page) ${chip(SHEETS)} ${chip(FIND)}`, driveId, driveName: 'Acme', driveSlug: 'acme',
    });
    return [SHEETS, FIND].filter((skill) => model.prompts.some((prompt) => prompt.includes(`## COMMAND: /${skill}`)));
  }

  it('should refuse the skills turned off for the agent', async () => {
    const agent = await agentWith({ enabledSkills: [FIND] });
    await db.insert(driveAgentMembers).values({ driveId, agentPageId: agent.id, role: 'MEMBER', addedBy: ownerId });
    expect(await mention(agent.id, ownerId)).toEqual([FIND]);
  });

  it("given a person's own Imago, should run every command", async () => {
    expect(await mention(imagoId, ownerId)).toEqual([SHEETS, FIND]);
  });

  it.each([
    ["someone else's Imago", () => otherId, false],
    ["a sender's key limited to drives", () => ownerId, true],
  ])('given %s, should run none', async (_what, senderId, limited) => {
    expect(await mention(imagoId, senderId(), limited)).toEqual([]);
  });
});
