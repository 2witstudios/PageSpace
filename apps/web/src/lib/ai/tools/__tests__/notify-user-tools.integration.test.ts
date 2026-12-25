/**
 * notify_user against a REAL Postgres (SLP-2.2): the real tool, the real agent-message service,
 * the real policy and rate limiter, the real createNotification. Only the outbound realtime
 * broadcast (fetch) is captured.
 *
 * What it proves: the recipient is always the run's owner (there is no input that names anyone
 * else, and extra keys are refused), the notification links to this turn's assistant message in
 * this conversation, the outcome comes back as delivered / held / dropped with its reason, and a
 * run with no conversation is refused rather than guessing.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { notifications } from '@pagespace/db/schema/notifications';
import { rateLimitBuckets } from '@pagespace/db/schema/rate-limit-buckets';
import { agentMessageDeliveries, userAgentMessagePreferences } from '@pagespace/db/schema/agent-messages';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { ensureTestDb } from '@/test/ensure-test-db';
import { notifyUserTools, notifyUserInputSchema, type NotifyUserOutput } from '../notify-user-tools';
import type { ToolExecutionContext } from '../../core/types';

const seededUserIds: string[] = [];

async function owner(timezone = 'UTC') {
  const user = await factories.createUser({ timezone });
  seededUserIds.push(user.id);
  const drive = await factories.createDrive(user.id);
  const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Research Agent' });
  return { user, drive, agent };
}

function contextFor(userId: string, agentPageId: string | null, overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    userId,
    accessActor: credentialActor(userId, { authenticatedAtMs: Date.now(), assurance: 'user_verified_passkey' }),
    conversationId: `conv-${userId}`,
    assistantMessageId: `msg-${Math.random().toString(36).slice(2)}`,
    timezone: 'UTC',
    chatSource: agentPageId ? { type: 'page', agentPageId, agentTitle: 'Research Agent' } : { type: 'global' },
    ...overrides,
  };
}

async function run(input: { title: string; message: string }, context: ToolExecutionContext): Promise<NotifyUserOutput> {
  const execute = notifyUserTools.notify_user.execute;
  if (!execute) throw new Error('notify_user has no execute');
  return (await execute(input, { toolCallId: 'call-1', messages: [], experimental_context: context })) as NotifyUserOutput;
}

beforeAll(async () => {
  await ensureTestDb();
  vi.stubEnv('WEB_APP_URL', 'https://app.pagespace.test');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (seededUserIds.length === 0) return;
  const idList = sql.join(seededUserIds.map((id) => sql`${id}`), sql`, `);
  await db.delete(rateLimitBuckets).where(sql`split_part(${rateLimitBuckets.key}, ':', 2) IN (${idList}) AND ${rateLimitBuckets.key} LIKE 'agent-message:%'`);
  await db.delete(agentMessageDeliveries).where(inArray(agentMessageDeliveries.userId, seededUserIds));
  await db.delete(notifications).where(inArray(notifications.userId, seededUserIds));
  await db.delete(userAgentMessagePreferences).where(inArray(userAgentMessagePreferences.userId, seededUserIds));
  await db.delete(pages).where(sql`${pages.driveId} IN (SELECT id FROM drives WHERE "ownerId" IN (${idList}))`);
  await deleteDrives(inArray(drives.ownerId, seededUserIds));
  await db.delete(users).where(inArray(users.id, seededUserIds));
});

describe('notify_user', () => {
  it('given a page agent turn, should notify the run owner with a link to this reply in this conversation', async () => {
    // Quiet hours off so the clock of the CI run cannot turn this into a hold.
    const { user, drive, agent } = await owner();
    await db.insert(userAgentMessagePreferences).values({ userId: user.id, quietHoursEnabled: false });
    const context = contextFor(user.id, agent.id);

    const result = await run({ title: 'Brief ready', message: 'The launch brief is done.' }, context);

    expect(result).toMatchObject({ status: 'delivered', reason: 'sent' });
    const rows = await db.select().from(notifications).where(eq(notifications.userId, user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'AGENT_MESSAGE',
      title: 'Research Agent: Brief ready',
      message: 'The launch brief is done.',
      pageId: agent.id,
      driveId: drive.id,
      metadata: {
        agentPageId: agent.id,
        conversationId: context.conversationId,
        messageId: context.assistantMessageId,
        agentName: 'Research Agent',
      },
    });
  });

  it('given a second person in the database, should never notify them — only the run owner', async () => {
    const a = await owner();
    const b = await owner();
    await db.insert(userAgentMessagePreferences).values({ userId: a.user.id, quietHoursEnabled: false });

    await run({ title: 'Hi', message: 'For you.' }, contextFor(a.user.id, a.agent.id));

    expect(await db.select().from(notifications).where(eq(notifications.userId, b.user.id))).toHaveLength(0);
    expect(await db.select().from(notifications).where(eq(notifications.userId, a.user.id))).toHaveLength(1);
  });

  it('given any attempt to name a recipient, the input schema should refuse it', () => {
    for (const extra of [{ userId: 'someone-else' }, { recipient: 'someone-else' }, { to: 'x@example.com' }]) {
      expect(notifyUserInputSchema.safeParse({ title: 't', message: 'm', ...extra }).success).toBe(false);
    }
    expect(notifyUserInputSchema.safeParse({ title: 't', message: 'm' }).success).toBe(true);
    expect(notifyUserInputSchema.safeParse({ title: '', message: 'm' }).success).toBe(false);
    expect(notifyUserInputSchema.safeParse({ title: 't'.repeat(81), message: 'm' }).success).toBe(false);
  });

  it('given the owner opted out, should report dropped with the reason and create nothing', async () => {
    const { user, agent } = await owner();
    await db.insert(userAgentMessagePreferences).values({ userId: user.id, agentMessagesEnabled: false });

    const result = await run({ title: 'Hi', message: 'Hello' }, contextFor(user.id, agent.id));

    expect(result).toMatchObject({ status: 'dropped', reason: 'opted_out' });
    expect(result.summary).toMatch(/turned agent messages off/);
    expect(await db.select().from(notifications).where(eq(notifications.userId, user.id))).toHaveLength(0);
  });

  it('given quiet hours that cover every minute of the day, should report held with when it will be released', async () => {
    const { user, agent } = await owner();
    // 00:00–23:59 is quiet for all but the last minute; pick a window that always contains "now".
    const now = new Date();
    const start = `${String((now.getUTCHours() + 23) % 24).padStart(2, '0')}:00`;
    const end = `${String((now.getUTCHours() + 2) % 24).padStart(2, '0')}:00`;
    await db.insert(userAgentMessagePreferences).values({ userId: user.id, quietHoursStart: start, quietHoursEnd: end });

    const result = await run({ title: 'Late', message: 'Night note' }, contextFor(user.id, agent.id));

    expect(result).toMatchObject({ status: 'held', reason: 'quiet_hours' });
    expect('releaseAt' in result && typeof result.releaseAt === 'string').toBe(true);
    expect(await db.select().from(notifications).where(eq(notifications.userId, user.id))).toHaveLength(0);
  });

  it('given the cap is spent, should report dropped for daily_cap', async () => {
    const { user, agent } = await owner();
    await db.insert(userAgentMessagePreferences).values({ userId: user.id, quietHoursEnabled: false, dailyCap: 1 });

    const first = await run({ title: '1', message: 'one' }, contextFor(user.id, agent.id));
    const second = await run({ title: '2', message: 'two' }, contextFor(user.id, agent.id));

    expect(first.status).toBe('delivered');
    expect(second).toMatchObject({ status: 'dropped', reason: 'daily_cap' });
  });

  it('given a Global Assistant turn, should notify with no agent page', async () => {
    const { user } = await owner();
    await db.insert(userAgentMessagePreferences).values({ userId: user.id, quietHoursEnabled: false });

    const result = await run({ title: 'Done', message: 'Finished.' }, contextFor(user.id, null));

    expect(result.status).toBe('delivered');
    const [row] = await db.select().from(notifications).where(eq(notifications.userId, user.id));
    expect(row).toMatchObject({ pageId: null, metadata: { agentPageId: null, agentName: 'Imago' } });
  });

  it('given a run with no conversation or reply to open, should refuse without notifying', async () => {
    const { user, agent } = await owner();
    const result = await run({ title: 'x', message: 'y' }, contextFor(user.id, agent.id, { assistantMessageId: undefined }));
    expect(result).toMatchObject({ status: 'unavailable', reason: 'no_conversation' });
    expect(await db.select().from(notifications).where(eq(notifications.userId, user.id))).toHaveLength(0);
  });
});
