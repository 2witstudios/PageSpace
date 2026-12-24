/**
 * SLP-2 agent messages in a real browser against the running web app and its database.
 *
 *  - Settings → Notifications → Agent messages: every control persists through the real route
 *    (a reload reads it back), and the browser's timezone is saved on app load.
 *  - A held agent-message notification is released by the REAL signed cron route, shows in the
 *    bell's list, and opening it lands on the agent's conversation scrolled to the
 *    message (SLP-2.1 deep link).
 *
 * Needs the web app running with the same DATABASE_URL and CRON_SECRET as this process.
 */
import { test, expect } from '../fixtures/auth.fixture';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { agentMessageDeliveries, userAgentMessagePreferences } from '@pagespace/db/schema/agent-messages';
import { factories } from '@pagespace/db/test/factories';
import { agentPagePath } from '../fixtures/chat.fixture';
import { hydrated, imagoAccountPath, imagoPath, pathnameIs } from '../fixtures/imago.fixture';
import { getSeedState } from '../fixtures/seed-state';
import { cronHeaders } from '../support/sign';

test.use({ timezoneId: 'Asia/Tokyo' });

test.describe('Agent messages', () => {
  test.beforeEach(async () => {
    const { userId } = getSeedState();
    await db.delete(userAgentMessagePreferences).where(eq(userAgentMessagePreferences.userId, userId));
    await db.update(users).set({ timezone: null, timezoneSource: null }).where(eq(users.id, userId));
  });

  test('settings persist, and the browser timezone is saved on app load', async ({ page }) => {
    const { userId } = getSeedState();

    await page.goto(imagoAccountPath('notifications'));
    const enabled = page.getByRole('switch', { name: 'Notify me when an agent messages me' });
    await expect(enabled).toHaveAttribute('data-state', 'checked');

    // App load saved the browser's zone (no timezone was stored).
    await expect.poll(async () => (await db.select({ tz: users.timezone }).from(users).where(eq(users.id, userId)))[0]?.tz).toBe('Asia/Tokyo');

    const cap = page.getByLabel('Daily limit');
    await cap.fill('12');
    await cap.press('Enter');
    await expect(page.getByText('Up to 12 agent messages a day')).toBeVisible();

    const from = page.getByLabel('From');
    await from.fill('21:30');
    await from.blur();
    await expect(page.getByText('Quiet hours updated')).toBeVisible();

    await enabled.click();
    await expect(page.getByText('Agent messages turned off')).toBeVisible();

    await page.reload();
    await expect(page.getByRole('switch', { name: 'Notify me when an agent messages me' })).toHaveAttribute('data-state', 'unchecked');
    await expect(page.getByLabel('Daily limit')).toHaveValue('12');
    await expect(page.getByLabel('From')).toHaveValue('21:30');
    await expect(page.getByText('in Asia/Tokyo')).toBeVisible();
  });

  test('a held notification is released by the cron and opens the conversation at the message', async ({ page, request, driveId }) => {
    const { userId } = getSeedState();
    const agent = await factories.createPage(driveId, { type: 'AI_CHAT', title: 'E2E Check-in Agent' });
    const opener = await factories.createChatMessage(agent.id, { userId, role: 'user', content: 'Check back on the launch brief tonight.' });
    const reply = await factories.createChatMessage(agent.id, {
      userId,
      conversationId: opener.conversationId,
      role: 'assistant',
      content: 'The launch brief is ready for your review.',
      createdAt: new Date(Date.now() + 1000),
    });

    // Held during quiet hours; its window has now closed.
    await db.insert(agentMessageDeliveries).values({
      userId,
      agentPageId: agent.id,
      driveId,
      conversationId: reply.conversationId,
      messageId: reply.id,
      agentName: 'E2E Check-in Agent',
      title: 'Brief ready',
      message: 'The launch brief is ready for your review.',
      outcome: 'held',
      reason: 'quiet_hours',
      localDate: new Date().toISOString().slice(0, 10),
      releaseAt: new Date(Date.now() - 60_000),
    });

    const path = '/api/cron/agent-messages-release';
    const tick = await request.get(path, { headers: cronHeaders({ method: 'GET', path }) });
    expect(tick.status()).toBe(200);
    expect((await tick.json()).released).toBeGreaterThanOrEqual(1);

    // The bell lists it, and its row opens the conversation the message is in.
    await page.goto(imagoPath(driveId, 'files'));
    await hydrated(page);
    await page.getByRole('button', { name: /^Notifications/ }).click();
    const row = page.getByRole('dialog', { name: 'Notifications' }).locator('[data-notification-type="AGENT_MESSAGE"]').filter({ hasText: 'Brief ready' });
    await expect(row).toBeVisible();
    await row.getByRole('button').first().click();

    await page.waitForURL(pathnameIs(agentPagePath(driveId, agent.id)));
    const message = page.locator(`[data-message-id="${reply.id}"]`);
    await expect(message).toBeVisible();
    await expect(message).toBeInViewport();
  });
});
