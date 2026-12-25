/**
 * Agent messages against a real Postgres (SLP-2.1, SLP-2.3): the REAL notifyOwnerOfAgentMessage
 * and releaseHeldAgentMessages, the REAL distributed rate limiter, the REAL createNotification
 * and the REAL email template. Only the outbound edges are captured: the realtime broadcast
 * (fetch), the push sender and the SMTP send.
 *
 * Requires DATABASE_URL → a migrated Postgres; fails loudly without one (requireDb).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { notifications } from '@pagespace/db/schema/notifications';
import { rateLimitBuckets } from '@pagespace/db/schema/rate-limit-buckets';
import { agentMessageDeliveries, userAgentMessagePreferences } from '@pagespace/db/schema/agent-messages';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';

const outbound = vi.hoisted(() => ({
  push: [] as Array<{ userId: string; payload: Record<string, unknown> }>,
  email: [] as Array<{ to: string; subject: string }>,
}));

vi.mock('../push-notifications', () => ({
  sendPushNotification: vi.fn(async (userId: string, payload: Record<string, unknown>) => {
    outbound.push.push({ userId, payload });
  }),
}));

vi.mock('../../services/email-service', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/email-service')>();
  return {
    ...real,
    sendEmail: vi.fn(async (options: { to: string; subject: string }) => {
      outbound.email.push({ to: options.to, subject: options.subject });
      return { status: 'sent' };
    }),
  };
});

const raise = vi.hoisted(() => ({ failNext: false }));
vi.mock('../notifications', async (importOriginal) => {
  const real = await importOriginal<typeof import('../notifications')>();
  return {
    ...real,
    createNotification: vi.fn(async (...args: Parameters<typeof real.createNotification>) => {
      if (raise.failNext) {
        raise.failNext = false;
        throw new Error('notification insert failed');
      }
      return real.createNotification(...args);
    }),
  };
});

import { notifyOwnerOfAgentMessage, releaseHeldAgentMessages, agentMessageCapKey, updateAgentMessagePreferences } from '../agent-messages';

const createdUserIds: string[] = [];
const fetchCalls: Array<{ url: string; body: string }> = [];

const waitFor = async (check: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for fan-out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

async function owner(timezone: string | null = 'Europe/London') {
  const user = await factories.createUser({ timezone });
  createdUserIds.push(user.id);
  const drive = await factories.createDrive(user.id);
  const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Imago' });
  return { user, drive, agent };
}

const request = (ctx: Awaited<ReturnType<typeof owner>>, overrides: Partial<Parameters<typeof notifyOwnerOfAgentMessage>[0]> = {}) => ({
  userId: ctx.user.id,
  agentPageId: ctx.agent.id,
  driveId: ctx.drive.id,
  conversationId: `conv_${ctx.user.id}`,
  messageId: `msg_${Math.random().toString(36).slice(2)}`,
  agentName: 'Imago',
  title: 'Draft is ready',
  message: 'I finished the launch brief you asked about.',
  ...overrides,
});

const LONDON_DAY = new Date('2026-01-15T14:00:00Z');
const LONDON_NIGHT = new Date('2026-01-15T23:00:00Z');

beforeAll(async () => {
  try {
    await db.execute(sql`SELECT 1`);
  } catch (error) {
    requireDb('agent-messages.integration.test.ts', error);
  }
  vi.stubEnv('WEB_APP_URL', 'https://app.pagespace.test');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
    fetchCalls.push({ url: String(url), body: String(init?.body ?? '') });
    return new Response('{}', { status: 200 });
  }));
});

afterEach(() => {
  outbound.push.length = 0;
  outbound.email.length = 0;
  fetchCalls.length = 0;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (createdUserIds.length === 0) return;
  await db.delete(rateLimitBuckets).where(sql`${rateLimitBuckets.key} LIKE 'agent-message:%' AND split_part(${rateLimitBuckets.key}, ':', 2) IN (${sql.join(createdUserIds.map((id) => sql`${id}`), sql`, `)})`);
  await db.delete(agentMessageDeliveries).where(inArray(agentMessageDeliveries.userId, createdUserIds));
  await db.delete(notifications).where(inArray(notifications.userId, createdUserIds));
  await db.delete(userAgentMessagePreferences).where(inArray(userAgentMessagePreferences.userId, createdUserIds));
  await db.delete(pages).where(sql`${pages.driveId} IN (SELECT id FROM drives WHERE "ownerId" IN (${sql.join(createdUserIds.map((id) => sql`${id}`), sql`, `)}))`);
  await deleteDrives(inArray(drives.ownerId, createdUserIds));
  await db.delete(users).where(inArray(users.id, createdUserIds));
});

describe('notifyOwnerOfAgentMessage', () => {
  it('given a daytime message, should create one AGENT_MESSAGE notification for the owner that reaches realtime, push and email, and record it delivered', async () => {
    const ctx = await owner();
    const req = request(ctx);

    const result = await notifyOwnerOfAgentMessage(req, LONDON_DAY);

    expect(result.status).toBe('delivered');
    const rows = await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'AGENT_MESSAGE',
      title: 'Imago: Draft is ready',
      message: req.message,
      pageId: ctx.agent.id,
      driveId: ctx.drive.id,
      metadata: { agentPageId: ctx.agent.id, conversationId: req.conversationId, messageId: req.messageId, agentName: 'Imago' },
    });
    expect(result.notificationId).toBe(rows[0].id);

    const [delivery] = await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.id, result.deliveryId));
    expect(delivery).toMatchObject({ outcome: 'delivered', reason: 'sent', notificationId: rows[0].id, localDate: '2026-01-15' });

    // Realtime (bell + toast + desktop all hang off notification:new).
    const broadcast = fetchCalls.find((call) => call.url.endsWith('/api/broadcast'));
    expect(broadcast && JSON.parse(broadcast.body)).toMatchObject({ channelId: `notifications:${ctx.user.id}`, event: 'notification:new' });
    // Push with the deep-link fields, and the email with its own template.
    await waitFor(() => outbound.push.some((p) => p.userId === ctx.user.id) && outbound.email.some((e) => e.to === ctx.user.email));
    expect(outbound.push.find((p) => p.userId === ctx.user.id)).toMatchObject({
      userId: ctx.user.id,
      payload: { data: { type: 'AGENT_MESSAGE', agentPageId: ctx.agent.id, conversationId: req.conversationId, messageId: req.messageId, driveId: ctx.drive.id } },
    });
    expect(outbound.email.find((e) => e.to === ctx.user.email)?.subject).toBe('Imago: Draft is ready');
  });

  it('given the owner opted out, should create no notification, record a drop with reason opted_out, and not spend the cap', async () => {
    const ctx = await owner();
    await updateAgentMessagePreferences(ctx.user.id, { agentMessagesEnabled: false });

    const result = await notifyOwnerOfAgentMessage(request(ctx), LONDON_DAY);

    expect(result).toMatchObject({ status: 'dropped', reason: 'opted_out' });
    expect(await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id))).toHaveLength(0);
    const buckets = await db.select().from(rateLimitBuckets).where(eq(rateLimitBuckets.key, agentMessageCapKey(ctx.user.id, '2026-01-15')));
    expect(buckets).toHaveLength(0);
  });

  it('given 8 concurrent messages against a cap of 3, should deliver exactly 3 and record the other 5 as dropped for daily_cap', async () => {
    const ctx = await owner();
    await updateAgentMessagePreferences(ctx.user.id, { dailyCap: 3 });

    const results = await Promise.all(Array.from({ length: 8 }, () => notifyOwnerOfAgentMessage(request(ctx), LONDON_DAY)));

    expect(results.filter((r) => r.status === 'delivered')).toHaveLength(3);
    expect(results.filter((r) => r.status === 'dropped' && r.reason === 'daily_cap')).toHaveLength(5);
    expect(await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id))).toHaveLength(3);
    const recorded = await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.userId, ctx.user.id));
    expect(recorded.filter((row) => row.reason === 'daily_cap')).toHaveLength(5);
  });

  it('given the next local day, should start a fresh cap', async () => {
    const ctx = await owner();
    await updateAgentMessagePreferences(ctx.user.id, { dailyCap: 1 });

    const first = await notifyOwnerOfAgentMessage(request(ctx), LONDON_DAY);
    const second = await notifyOwnerOfAgentMessage(request(ctx), new Date('2026-01-15T15:00:00Z'));
    const nextDay = await notifyOwnerOfAgentMessage(request(ctx), new Date('2026-01-16T14:00:00Z'));

    expect([first.status, second.status, nextDay.status]).toEqual(['delivered', 'dropped', 'delivered']);
  });

  it('given a message in quiet hours, should hold it with no notification, push or email, and record when it will be released', async () => {
    const ctx = await owner();

    const result = await notifyOwnerOfAgentMessage(request(ctx), LONDON_NIGHT);

    expect(result).toMatchObject({ status: 'held', reason: 'quiet_hours' });
    expect(result.releaseAt?.toISOString()).toBe('2026-01-16T08:00:00.000Z');
    expect(await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id))).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(outbound.push.filter((p) => p.userId === ctx.user.id)).toHaveLength(0);
    expect(outbound.email.filter((e) => e.to === ctx.user.email)).toHaveLength(0);
    expect(fetchCalls.filter((call) => call.body.includes(ctx.user.id))).toHaveLength(0);
  });

  it('given no stored timezone, should judge quiet hours in UTC', async () => {
    const ctx = await owner(null);
    // 23:00Z is quiet in UTC (and would not be in, say, New York).
    const result = await notifyOwnerOfAgentMessage(request(ctx), new Date('2026-01-15T23:00:00Z'));
    expect(result.status).toBe('held');
  });
});

describe('notifyOwnerOfAgentMessage when the notification cannot be created', () => {
  it('should record the call as dropped/failed, give the cap slot back, and surface the error', async () => {
    const ctx = await owner();
    await updateAgentMessagePreferences(ctx.user.id, { dailyCap: 1 });
    raise.failNext = true;

    await expect(notifyOwnerOfAgentMessage(request(ctx), LONDON_DAY)).rejects.toThrow('notification insert failed');

    const [row] = await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.userId, ctx.user.id));
    expect(row).toMatchObject({ outcome: 'dropped', reason: 'failed', notificationId: null });
    // The refunded slot lets the next call through, despite a cap of 1.
    const next = await notifyOwnerOfAgentMessage(request(ctx), LONDON_DAY);
    expect(next.status).toBe('delivered');
  });
});

describe('releaseHeldAgentMessages', () => {
  it('given a claim left behind by a process that died mid-tick, should take it over after the stale window', async () => {
    const ctx = await owner();
    const held = await notifyOwnerOfAgentMessage(request(ctx), LONDON_NIGHT);
    // Claimed at 08:01 and never raised (the worker was killed).
    await db.update(agentMessageDeliveries).set({ releasedAt: new Date('2026-01-16T08:01:00Z') }).where(eq(agentMessageDeliveries.id, held.deliveryId));

    await releaseHeldAgentMessages(new Date('2026-01-16T08:05:00Z'));
    expect(await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id))).toHaveLength(0);

    await releaseHeldAgentMessages(new Date('2026-01-16T08:20:00Z'));
    const raised = await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id));
    expect(raised).toHaveLength(1);
    const [row] = await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.id, held.deliveryId));
    expect(row.notificationId).toBe(raised[0].id);
  });

  it('given held messages whose quiet window closed, should raise each exactly once even when two ticks race', async () => {
    const ctx = await owner();
    const held = await Promise.all([1, 2, 3].map(() => notifyOwnerOfAgentMessage(request(ctx), LONDON_NIGHT)));
    expect(held.every((r) => r.status === 'held')).toBe(true);

    // Before the window closes: nothing.
    const early = await releaseHeldAgentMessages(new Date('2026-01-16T07:59:00Z'));
    expect(early.released).toBe(0);

    const [a, b] = await Promise.all([
      releaseHeldAgentMessages(new Date('2026-01-16T08:01:00Z')),
      releaseHeldAgentMessages(new Date('2026-01-16T08:01:00Z')),
    ]);

    expect(a.released + b.released).toBeGreaterThanOrEqual(3);
    const raised = await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id));
    expect(raised).toHaveLength(3);
    const rows = await db.select().from(agentMessageDeliveries).where(inArray(agentMessageDeliveries.id, held.map((r) => r.deliveryId)));
    expect(rows.every((row) => row.outcome === 'delivered' && row.reason === 'released' && row.releasedAt !== null && row.notificationId !== null)).toBe(true);

    // A later tick finds nothing left.
    await releaseHeldAgentMessages(new Date('2026-01-16T09:00:00Z'));
    expect(await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id))).toHaveLength(3);
  });

  it('given a released notification the person then deletes, should never raise it again on later ticks', async () => {
    const ctx = await owner();
    const held = await notifyOwnerOfAgentMessage(request(ctx), LONDON_NIGHT);
    await releaseHeldAgentMessages(new Date('2026-01-16T08:01:00Z'));
    const [raised] = await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id));
    expect(raised).toBeTruthy();

    // The person deletes it from the bell: the FK nulls the row's notificationId.
    await db.delete(notifications).where(eq(notifications.id, raised.id));

    await releaseHeldAgentMessages(new Date('2026-01-16T08:30:00Z'));
    await releaseHeldAgentMessages(new Date('2026-01-16T12:00:00Z'));

    expect(await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id))).toHaveLength(0);
    const [row] = await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.id, held.deliveryId));
    expect(row).toMatchObject({ outcome: 'delivered', reason: 'released', notificationId: null });
  });

  it('given the owner opted out while it was held, should drop it at release with reason opted_out_before_release', async () => {
    const ctx = await owner();
    const held = await notifyOwnerOfAgentMessage(request(ctx), LONDON_NIGHT);
    await updateAgentMessagePreferences(ctx.user.id, { agentMessagesEnabled: false });

    await releaseHeldAgentMessages(new Date('2026-01-16T08:01:00Z'));

    expect(await db.select().from(notifications).where(eq(notifications.userId, ctx.user.id))).toHaveLength(0);
    const [row] = await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.id, held.deliveryId));
    expect(row).toMatchObject({ outcome: 'dropped', reason: 'opted_out_before_release' });
  });
});
