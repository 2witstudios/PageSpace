import { test, expect } from '@playwright/test';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { notifications } from '@pagespace/db/schema/notifications';
import { agentMessageDeliveries, userAgentMessagePreferences } from '@pagespace/db/schema/agent-messages';
import { seedUser, createAgentPage } from '../support/db';
import { cronHeaders } from '../support/sign';

/**
 * SLP-3.5 on the production build: a dream's morning check-in fires and the agent tells its
 * owner.
 *
 * A dream schedules each follow-up as an `agent_wakeups` row (createdBy 'dream') in the agent's
 * "Dream check-ins" conversation — that half is proven against Postgres by
 * apps/web/src/lib/dreams/__tests__/dream-service.integration.test.ts. This spec takes such a row
 * as the dream leaves it and drives the rest for real: the signed wakeups cron claims it, the
 * dispatch route runs a turn in that conversation, the model (the OpenRouter stand-in, told to
 * call notify_user) decides a message is worthwhile, and notify_user raises an AGENT_MESSAGE
 * notification for the owner — or, inside quiet hours, holds it (SLP-2.3).
 */

test.use({ storageState: { cookies: [], origins: [] } });
test.setTimeout(150_000);

const mockOrigin = `http://127.0.0.1:${process.env.E2E_MOCK_OPENROUTER_PORT ?? 4998}`;

/** The prompt a dream gives a follow-up's check-in (dream-check-ins.ts `buildCheckInPrompt`). */
function checkInPrompt(topic: string, reason: string): string {
  return [
    'Morning check-in from last night\'s dream.',
    `Follow-up: ${topic}`,
    `Why: ${reason}`,
    '',
    'First look at the current state with your tools: it may already be done or no longer matter.',
    'Then decide whether a short message to the person is worthwhile right now.',
    '- If it is: write the message here, brief and specific, and call notify_user so they are told about it.',
    '- If it is not: reply with one short line saying no check-in is needed, and do not call notify_user.',
  ].join('\n');
}

async function dueDreamCheckIn(ownerId: string, driveId: string) {
  const agentPageId = await createAgentPage(driveId, ownerId);
  const conversationId = createId();
  await db.insert(conversations).values({
    id: conversationId, userId: ownerId, type: 'page', contextId: agentPageId, title: 'Dream check-ins', updatedAt: new Date(),
  });
  const [wakeup] = await db.insert(agentWakeups).values({
    userId: ownerId,
    agentPageId,
    conversationId,
    driveId,
    kind: 'at',
    prompt: checkInPrompt('Check whether the launch review agenda was written', 'The launch review moved to Friday'),
    fireAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    createdBy: 'dream',
  }).returning();
  return { agentPageId, conversationId, wakeupId: wakeup.id };
}

async function fireDueWakeups(request: import('@playwright/test').APIRequestContext) {
  const path = '/api/cron/agent-wakeups';
  const response = await request.post(path, { headers: cronHeaders({ path }) });
  expect(response.status()).toBe(200);
}

async function wakeupStatus(wakeupId: string) {
  const [row] = await db.select({ status: agentWakeups.status, error: agentWakeups.error }).from(agentWakeups).where(eq(agentWakeups.id, wakeupId));
  return row;
}

test.describe('SLP-3.5 a dream check-in fires and may notify the owner', () => {
  test.beforeEach(async ({ request }) => {
    await request.post(`${mockOrigin}/__reset`);
  });

  test('the agent decides a message is worthwhile, writes it in Dream check-ins and notify_user raises an AGENT_MESSAGE for the owner', async ({ request }) => {
    const owner = await seedUser({ name: 'Morning Person' });
    await db.update(users).set({ timezone: 'UTC' }).where(eq(users.id, owner.userId));
    // No quiet hours: this case is the delivered path.
    await db.insert(userAgentMessagePreferences).values({ userId: owner.userId, quietHoursEnabled: false });
    const checkIn = await dueDreamCheckIn(owner.userId, owner.driveId);

    await request.post(`${mockOrigin}/__next-tool`, {
      data: { name: 'notify_user', arguments: { title: 'Launch review agenda', message: 'The launch review is Friday and its agenda is still not written.' } },
    });
    await fireDueWakeups(request);

    await expect.poll(async () => (await wakeupStatus(checkIn.wakeupId))?.status, { timeout: 90_000 }).toBe('fired');

    // The wakeup is marked fired once the dispatch is accepted; the turn (and its notify_user) finishes after.
    const deliveriesOf = () => db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.userId, owner.userId));
    await expect.poll(async () => (await deliveriesOf()).length, { timeout: 90_000 }).toBe(1);
    const delivered = await deliveriesOf();
    expect(delivered[0]).toMatchObject({ outcome: 'delivered', conversationId: checkIn.conversationId, agentPageId: checkIn.agentPageId, title: 'Launch review agenda' });

    const raised = await db.select().from(notifications).where(and(eq(notifications.userId, owner.userId), eq(notifications.type, 'AGENT_MESSAGE')));
    expect(raised).toHaveLength(1);

    // The check-in turn and the agent's reply are in the Dream check-ins conversation.
    const thread = await db.select({ role: messages.role }).from(messages).where(eq(messages.conversationId, checkIn.conversationId));
    expect(thread.some((m) => m.role === 'user')).toBe(true);
    expect(thread.some((m) => m.role === 'assistant')).toBe(true);
  });

  test('inside the owner\'s quiet hours the message stays in chat and the notification is held (SLP-2.3)', async ({ request }) => {
    const owner = await seedUser({ name: 'Night Owl' });
    await db.update(users).set({ timezone: 'UTC' }).where(eq(users.id, owner.userId));
    // Quiet all day: the window opens a minute ago and closes two minutes ago, wrapping midnight round to now.
    const hhmm = (msAgo: number) => {
      const t = new Date(Date.now() - msAgo);
      return `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
    };
    await db.insert(userAgentMessagePreferences).values({
      userId: owner.userId, quietHoursEnabled: true, quietHoursStart: hhmm(60_000), quietHoursEnd: hhmm(120_000),
    });
    const checkIn = await dueDreamCheckIn(owner.userId, owner.driveId);

    await request.post(`${mockOrigin}/__next-tool`, {
      data: { name: 'notify_user', arguments: { title: 'Launch review agenda', message: 'The agenda is still not written.' } },
    });
    await fireDueWakeups(request);

    await expect.poll(async () => (await wakeupStatus(checkIn.wakeupId))?.status, { timeout: 90_000 }).toBe('fired');
    const deliveriesOf = () => db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.userId, owner.userId));
    await expect.poll(async () => (await deliveriesOf()).length, { timeout: 90_000 }).toBe(1);
    const held = await deliveriesOf();
    expect(held[0]).toMatchObject({ outcome: 'held', reason: 'quiet_hours', conversationId: checkIn.conversationId });
    const raised = await db.select().from(notifications).where(and(eq(notifications.userId, owner.userId), eq(notifications.type, 'AGENT_MESSAGE')));
    expect(raised).toHaveLength(0);
  });
});
