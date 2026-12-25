/**
 * The wakeup tools as a model calls them: a real `generateText` run whose
 * (mock) model emits a `schedule_wakeup` / `watch` / `list_wakeups` /
 * `cancel_wakeup` call, executed by the REAL tool against a REAL Postgres.
 * Only the language model is simulated — it is what decides to call the tool;
 * the tool, its binding, its refusals and the row it writes are the shipped
 * code.
 *
 * Requires DATABASE_URL → a Postgres with migrations applied.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { generateText, stepCountIs, type ToolSet } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { imagoDriveAccess } from '@pagespace/db/schema/imago-drive-access';
import { organizations } from '@pagespace/db/schema/organizations';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { conversations } from '@pagespace/db/schema/conversations';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { factories } from '@pagespace/db/test/factories';
import { automationActor, credentialActor, inDrives } from '@pagespace/lib/permissions/access-actor';
import { wakeupTools } from '../wakeup-tools';
import { createWakeup } from '@/lib/wakeups/wakeup-service';
import type { ToolExecutionContext } from '../../core/types';

const ownerIds: string[] = [];
let ownerId = '';
let strangerId = '';
let driveId = '';
let agentPageId = '';
let docPageId = '';
let conversationId = '';

beforeAll(async () => {
  const owner = await factories.createUser();
  const stranger = await factories.createUser();
  ownerId = owner.id;
  strangerId = stranger.id;
  ownerIds.push(owner.id, stranger.id);
  const drive = await factories.createDrive(owner.id);
  driveId = drive.id;
  agentPageId = (await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Imago' })).id;
  docPageId = (await factories.createPage(drive.id, { type: 'DOCUMENT', title: 'Roadmap' })).id;
});

beforeEach(async () => {
  conversationId = createId();
  await db.insert(conversations).values({ id: conversationId, userId: ownerId, type: 'page', contextId: agentPageId, updatedAt: new Date() });
});

afterAll(async () => {
  if (ownerIds.length > 0) await db.delete(users).where(inArray(users.id, ownerIds));
});

function contextFor(userId: string, over: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    userId,
    accessActor: credentialActor(userId, null),
    conversationId,
    timezone: 'Europe/London',
    chatSource: { type: 'page', agentPageId, agentTitle: 'Imago' },
    ...over,
  };
}

/** One model step that calls `toolName` with `input`; returns what the tool handed back. */
async function callAsModel(toolName: keyof typeof wakeupTools, input: Record<string, unknown>, ctx: ToolExecutionContext) {
  let step = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      step += 1;
      if (step > 1) {
        return {
          content: [{ type: 'text', text: 'done' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          warnings: [],
        };
      }
      return {
        content: [{ type: 'tool-call', toolCallId: 'call-1', toolName, input: JSON.stringify(input) }],
        finishReason: { unified: 'tool-calls', raw: 'tool_use' },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        warnings: [],
      };
    },
  });
  const result = await generateText({
    model,
    prompt: 'check back on this later',
    tools: wakeupTools as unknown as ToolSet,
    stopWhen: stepCountIs(2),
    experimental_context: ctx,
  });
  const toolResult = result.steps.flatMap((s) => s.toolResults).find((r) => r.toolName === toolName);
  if (!toolResult) throw new Error(`the model's ${toolName} call produced no tool result`);
  return toolResult.output as Record<string, unknown>;
}

describe('a run confined to some drives', () => {
  it('should not schedule a wakeup or a watch, which would run without that confinement', async () => {
    const confined = contextFor(ownerId, { accessActor: automationActor(ownerId, 'workflow:cron', inDrives(driveId)) });

    for (const [name, input] of [
      ['schedule_wakeup', { delaySeconds: 120, prompt: 'Look again.' }],
      ['watch', { pageIds: [docPageId], prompt: 'Look again.' }],
    ] as const) {
      expect(await callAsModel(name, input, confined)).toMatchObject({ success: false, error: expect.stringContaining('scheduled or triggered run') });
    }
    expect(await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId))).toEqual([]);
  });
});

describe('schedule_wakeup — a real tool call', () => {
  it('should write a pending row bound to this conversation and agent, and report the local fire time', async () => {
    const before = Date.now();
    const output = await callAsModel('schedule_wakeup', { delaySeconds: 120, prompt: 'See if the deploy finished.' }, contextFor(ownerId));

    expect(output).toMatchObject({ success: true, wakeupId: expect.any(String), fireAtLocal: expect.stringContaining('(Europe/London)') });
    const [row] = await db.select().from(agentWakeups).where(eq(agentWakeups.id, output.wakeupId as string));
    expect(row).toMatchObject({
      userId: ownerId,
      agentPageId,
      conversationId,
      driveId,
      kind: 'at',
      status: 'pending',
      createdBy: 'agent',
      prompt: 'See if the deploy finished.',
    });
    expect(row.fireAt!.getTime()).toBeGreaterThanOrEqual(before + 119_000);
    expect(row.fireAt!.getTime()).toBeLessThanOrEqual(Date.now() + 121_000);
  });

  it('given a delay under 60s, should hand the model a readable refusal and write nothing', async () => {
    const output = await callAsModel('schedule_wakeup', { delaySeconds: 30, prompt: 'too soon' }, contextFor(ownerId));
    expect(output).toEqual({ success: false, error: expect.stringContaining('at least 60 seconds') });
    expect(await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId))).toHaveLength(0);
  });

  it('given a horizon beyond 90 days, should refuse readably', async () => {
    const output = await callAsModel('schedule_wakeup', { delaySeconds: 91 * 86400, prompt: 'far' }, contextFor(ownerId));
    expect(output).toEqual({ success: false, error: expect.stringContaining('at most 90 days') });
  });

  it('given no conversation in context, should refuse readably', async () => {
    const output = await callAsModel('schedule_wakeup', { delaySeconds: 120, prompt: 'x' }, contextFor(ownerId, { conversationId: undefined }));
    expect(output).toEqual({ success: false, error: expect.stringContaining('not running in a saved conversation') });
  });

  it('given a conversation the turn\'s user does not own, should refuse readably', async () => {
    const output = await callAsModel('schedule_wakeup', { delaySeconds: 120, prompt: 'x' }, contextFor(strangerId));
    expect(output).toEqual({ success: false, error: expect.stringContaining('belongs to another person') });
  });

  it('given 20 pending wakeups for the agent, should refuse the 21st readably', async () => {
    await db.insert(agentWakeups).values(
      Array.from({ length: 20 }, () => ({
        userId: ownerId, agentPageId, conversationId, driveId, kind: 'at' as const, prompt: 'filler',
        fireAt: new Date(Date.now() + 3600_000), expiresAt: new Date(Date.now() + 90_000_000),
      })),
    );
    const output = await callAsModel('schedule_wakeup', { delaySeconds: 120, prompt: 'one more' }, contextFor(ownerId));
    expect(output).toEqual({ success: false, error: expect.stringContaining('limit is 20') });
    await db.update(agentWakeups).set({ status: 'cancelled' }).where(and(eq(agentWakeups.userId, ownerId), eq(agentWakeups.status, 'pending')));
  });

  it('given concurrent calls at 19 pending, should admit exactly one more (the cap holds under a race)', async () => {
    await db.insert(agentWakeups).values(
      Array.from({ length: 19 }, () => ({
        userId: ownerId, agentPageId, conversationId, driveId, kind: 'at' as const, prompt: 'filler',
        fireAt: new Date(Date.now() + 3600_000), expiresAt: new Date(Date.now() + 90_000_000),
      })),
    );
    const outputs = await Promise.all(
      Array.from({ length: 5 }, () => callAsModel('schedule_wakeup', { delaySeconds: 120, prompt: 'race' }, contextFor(ownerId))),
    );
    expect(outputs.filter((o) => o.success === true)).toHaveLength(1);
    await db.update(agentWakeups).set({ status: 'cancelled' }).where(and(eq(agentWakeups.userId, ownerId), eq(agentWakeups.status, 'pending')));
  });
});

describe('createWakeup — the cap under a real race', () => {
  it('given 15 pending and 20 concurrent creates, should admit exactly 5', async () => {
    await db.insert(agentWakeups).values(
      Array.from({ length: 15 }, () => ({
        userId: ownerId, agentPageId, conversationId, driveId, kind: 'at' as const, prompt: 'filler',
        fireAt: new Date(Date.now() + 3600_000), expiresAt: new Date(Date.now() + 90_000_000),
      })),
    );
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        createWakeup({ userId: ownerId, agentPageId, conversationId, driveId, prompt: 'race', delaySeconds: 120 }),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    const live = await db.select().from(agentWakeups).where(and(eq(agentWakeups.userId, ownerId), eq(agentWakeups.status, 'pending')));
    expect(live).toHaveLength(20);
    await db.update(agentWakeups).set({ status: 'cancelled' }).where(and(eq(agentWakeups.userId, ownerId), eq(agentWakeups.status, 'pending')));
  });
});

describe('scoped credentials (PR review P1)', () => {
  it.each(['schedule_wakeup', 'watch'] as const)('given a drive-scoped MCP credential, %s should refuse and write nothing', async (toolName) => {
    const input = toolName === 'watch' ? { pageIds: [docPageId], prompt: 'x' } : { delaySeconds: 120, prompt: 'x' };
    const output = await callAsModel(toolName, input, contextFor(ownerId, { mcpAllowedDriveIds: [driveId], mcpTokenId: 'tok-1' }));
    expect(output).toEqual({ success: false, error: expect.stringContaining('drive-scoped') });
    expect(await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId))).toHaveLength(0);
  });
});

describe('watch — a real tool call', () => {
  it('should write an active watch on the target with the default 7-day expiry', async () => {
    const output = await callAsModel('watch', { pageIds: [docPageId], prompt: 'Summarise edits', operations: ['update'] }, contextFor(ownerId));
    expect(output).toMatchObject({ success: true, watching: ['Roadmap'] });
    const [row] = await db.select().from(agentWakeups).where(eq(agentWakeups.id, output.watchId as string));
    expect(row).toMatchObject({ kind: 'watch', status: 'pending', fireAt: null, driveId, watch: { pageIds: [docPageId], operations: ['update'], targetTitles: ['Roadmap'] } });
    const days = (row.expiresAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);
  });

  it('given a page in a drive the agent is not in, should say so and write nothing; an agent with the person\'s own access may watch it', async () => {
    const elsewhere = (await factories.createDrive(ownerId)).id;
    const page = (await factories.createPage(elsewhere, { type: 'DOCUMENT', title: 'Elsewhere' })).id;
    const input = { pageIds: [page], prompt: 'p' };
    expect(await callAsModel('watch', input, contextFor(ownerId))).toEqual({ success: false, error: expect.stringContaining('not in the drive') });
    expect(await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId))).toEqual([]);

    await db.update(pages).set({ userScopedAccess: true }).where(eq(pages.id, agentPageId));
    try {
      expect(await callAsModel('watch', input, contextFor(ownerId))).toMatchObject({ success: true });
    } finally {
      await db.update(pages).set({ userScopedAccess: false }).where(eq(pages.id, agentPageId));
    }
  });

  it('names adding the agent to the drive only where that can be done', async () => {
    const answerFor = async (drive: string) => {
      const page = (await factories.createPage(drive, { type: 'DOCUMENT', title: 'Elsewhere' })).id;
      return (await callAsModel('watch', { pageIds: [page], prompt: 'p' }, contextFor(ownerId))).error;
    };
    const shared = (await factories.createDrive(ownerId)).id;
    expect(await answerFor(shared)).toContain('can add it there');

    const home = (await factories.createDrive(ownerId, { kind: 'HOME' })).id;
    expect(await answerFor(home)).toBe('This agent is not in the drive of those pages.');

    const [org] = await db.insert(organizations).values({ name: 'Org', slug: createId(), ownerId, policies: { crossDriveAgents: false } }).returning();
    await db.update(drives).set({ orgId: org.id }).where(eq(drives.id, shared));
    try {
      expect(await answerFor(shared)).toBe('This agent is not in the drive of those pages.');
    } finally {
      await db.update(drives).set({ orgId: null }).where(eq(drives.id, shared));
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
  });

  it('given Imago in a drive the person keeps it out of, or the Imago of someone else, should refuse and write nothing', async () => {
    const watch = () => callAsModel('watch', { pageIds: [docPageId], prompt: 'p' }, contextFor(ownerId));
    try {
      await db.insert(userBuiltinAgents).values({ userId: ownerId, key: 'imago', pageId: agentPageId });
      await db.insert(imagoDriveAccess).values({ userId: ownerId, driveId, enabled: false });
      expect(await watch()).toEqual({ success: false, error: expect.stringContaining('turned Imago off') });

      await db.update(userBuiltinAgents).set({ userId: strangerId }).where(eq(userBuiltinAgents.pageId, agentPageId));
      expect(await watch()).toEqual({ success: false, error: expect.stringContaining('only for the person it belongs to') });
      expect(await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId))).toEqual([]);
    } finally {
      await db.delete(userBuiltinAgents).where(eq(userBuiltinAgents.pageId, agentPageId));
      await db.delete(imagoDriveAccess).where(eq(imagoDriveAccess.driveId, driveId));
    }
  });

  it('given a page the owner cannot view, should refuse without saying whether it exists', async () => {
    const output = await callAsModel('watch', { pageIds: ['no-such-page'], prompt: 'x' }, contextFor(ownerId));
    expect(output).toEqual({ success: false, error: expect.stringContaining('not found, or you cannot view it') });
  });

  it('given a document as a folder target, should refuse', async () => {
    const output = await callAsModel('watch', { folderIds: [docPageId], prompt: 'x' }, contextFor(ownerId));
    expect(output).toEqual({ success: false, error: expect.stringContaining('not a folder') });
  });

  it('given an expiry beyond 90 days, should refuse', async () => {
    const output = await callAsModel('watch', { pageIds: [docPageId], prompt: 'x', expiresIn: '120d' }, contextFor(ownerId));
    expect(output).toEqual({ success: false, error: expect.stringContaining('at most 90 days') });
  });
});

describe('list_wakeups and cancel_wakeup — real tool calls', () => {
  it('should list the agent\'s pending wakeups, then cancel one so it no longer lists', async () => {
    const scheduled = await callAsModel('schedule_wakeup', { delaySeconds: 600, prompt: 'List me' }, contextFor(ownerId));
    const listed = await callAsModel('list_wakeups', {}, contextFor(ownerId));
    const items = listed.wakeups as Array<{ id: string; inThisConversation: boolean }>;
    expect(items.find((w) => w.id === scheduled.wakeupId)).toMatchObject({ inThisConversation: true });

    const cancelled = await callAsModel('cancel_wakeup', { wakeupId: scheduled.wakeupId }, contextFor(ownerId));
    expect(cancelled).toMatchObject({ success: true });
    const [row] = await db.select().from(agentWakeups).where(eq(agentWakeups.id, scheduled.wakeupId as string));
    expect(row.status).toBe('cancelled');

    const again = await callAsModel('list_wakeups', {}, contextFor(ownerId));
    expect((again.wakeups as Array<{ id: string }>).some((w) => w.id === scheduled.wakeupId)).toBe(false);
  });

  it('should say which watches are quiet because the agent is not in their drive', async () => {
    const elsewhere = (await factories.createDrive(ownerId)).id;
    const page = (await factories.createPage(elsewhere, { type: 'DOCUMENT', title: 'Elsewhere' })).id;
    await db.insert(driveAgentMembers).values({ driveId: elsewhere, agentPageId, role: 'MEMBER', addedBy: ownerId });
    const here = await callAsModel('watch', { pageIds: [docPageId], prompt: 'here' }, contextFor(ownerId));
    const there = await callAsModel('watch', { pageIds: [page], prompt: 'there' }, contextFor(ownerId));
    const quiet = async () => {
      const { wakeups } = await callAsModel('list_wakeups', {}, contextFor(ownerId));
      return [here, there].map(({ watchId }) => (wakeups as Array<{ id: string; quiet: string | null }>).find(({ id }) => id === watchId)?.quiet);
    };
    expect(await quiet()).toEqual([null, null]);
    await db.delete(driveAgentMembers).where(eq(driveAgentMembers.driveId, elsewhere));
    expect(await quiet()).toEqual([null, "the agent isn't in that drive"]);
  });

  it('given another person\'s wakeup id, should answer as not found', async () => {
    const scheduled = await callAsModel('schedule_wakeup', { delaySeconds: 600, prompt: 'mine' }, contextFor(ownerId));
    const output = await callAsModel('cancel_wakeup', { wakeupId: scheduled.wakeupId }, contextFor(strangerId, { conversationId: undefined }));
    expect(output).toEqual({ success: false, error: expect.stringContaining('No pending wakeup') });
  });
});
