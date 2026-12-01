import { test, expect, type BrowserContext } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { seedUser, createAgentPage, seedChatConversation } from '../support/db';
import { authedContext, gotoChatPage } from '../fixtures/chat.fixture';

/**
 * Agent wakeups and watches in the browser (epic Agent Sleep, SLP-1.2 / SLP-1.4):
 *
 *   - a delivered wakeup turn renders as a labelled "Scheduled wakeup — set …" card, never as
 *     the human's bubble;
 *   - the conversation shows its pending wakeups as a chip, and one can be cancelled from it;
 *   - agent settings → Scheduled lists the pending wakeups and active watches with Cancel.
 *
 * The rows are seeded directly (the tool, the cron and the delivery are proven against
 * Postgres in apps/web); what is under test here is what a person sees and does.
 */

test.use({ storageState: { cookies: [], origins: [] } });
test.setTimeout(120_000);

const openContexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(openContexts.map((c) => c.close()));
  openContexts.length = 0;
});

function wakeupMessageContent(prompt: string, setAt: Date): string {
  const text = `[Scheduled wakeup] You scheduled this check-in for yourself in this conversation.\nNobody typed this message: it is your own note, delivered now.\n\n${prompt}`;
  return JSON.stringify({
    textParts: [text],
    dataParts: [
      {
        type: 'data-wakeup',
        data: { wakeupId: 'seeded', kind: 'at', setAt: setAt.toISOString(), createdBy: 'agent', prompt, changes: [], overflow: 0, targetTitles: [] },
      },
    ],
    partsOrder: [
      { index: 0, type: 'text' },
      { index: 1, type: 'data-wakeup' },
    ],
    originalContent: text,
  });
}

test.describe('agent wakeups and watches', () => {
  test('labels a delivered wakeup, shows pending wakeups as a chip, and cancels one from it', async ({ browser, baseURL }) => {
    const user = await seedUser();
    const pageId = await createAgentPage(user.driveId, user.userId);
    const conversationId = await seedChatConversation(pageId, user.userId, {
      contents: ['Can you check the deploy in an hour?', 'Sure — I will check back.'],
    });
    await factories.createChatMessage(pageId, {
      conversationId,
      userId: user.userId,
      role: 'user',
      source: 'wakeup',
      content: wakeupMessageContent('Check whether the deploy finished.', new Date(Date.now() - 60 * 60 * 1000)),
      createdAt: new Date(),
    });
    const [timed] = await db
      .insert(agentWakeups)
      .values({
        userId: user.userId, agentPageId: pageId, conversationId, driveId: user.driveId, kind: 'at',
        prompt: 'Look at the deploy again', fireAt: new Date(Date.now() + 2 * 3600_000), expiresAt: new Date(Date.now() + 26 * 3600_000),
      })
      .returning();
    await db.insert(agentWakeups).values({
      userId: user.userId, agentPageId: pageId, conversationId, driveId: user.driveId, kind: 'watch',
      prompt: 'Summarise roadmap edits', watch: { pageIds: [pageId], targetTitles: ['Roadmap'] }, expiresAt: new Date(Date.now() + 7 * 86_400_000),
    });

    const context = await authedContext(browser, user.sessionToken, baseURL!);
    openContexts.push(context);
    const page = await context.newPage();
    await gotoChatPage(page, user.driveId, pageId);
    const chat = page.getByTestId('session-chat');

    // The delivered wakeup is labelled, and is not a human bubble.
    await expect(chat.getByTestId('wakeup-turn-label')).toHaveText(/^Scheduled wakeup — set (today|yesterday) \d{2}:\d{2}$/);
    await expect(chat.getByTestId('wakeup-turn')).toContainText('Check whether the deploy finished.');
    await expect(chat.getByTestId('chat-message').filter({ hasText: 'Check whether the deploy finished.' })).toHaveCount(0);

    // The chip names the soonest wakeup and the rest.
    const chip = chat.getByTestId('pending-wakeups-chip');
    await expect(chip).toHaveText(/will check back (today|tomorrow) \d{2}:\d{2} · \+1 more/);

    await chip.click();
    const timedRow = page.locator(`[data-testid="scheduled-wakeup-row"][data-wakeup-id="${timed.id}"]`);
    await expect(timedRow).toContainText('Look at the deploy again');
    await timedRow.getByRole('button', { name: /Cancel wakeup/ }).click();

    await expect(chip).toHaveText(/is watching Page Roadmap/);
    await expect.poll(async () => (await db.select().from(agentWakeups).where(eq(agentWakeups.id, timed.id)))[0]?.status).toBe('cancelled');
  });

  test('agent settings → Scheduled lists pending wakeups and watches, each cancellable', async ({ browser, baseURL }) => {
    const user = await seedUser();
    const pageId = await createAgentPage(user.driveId, user.userId);
    const conversationId = await seedChatConversation(pageId, user.userId, { contents: ['hello', 'hi'] });
    const [watch] = await db
      .insert(agentWakeups)
      .values({
        userId: user.userId, agentPageId: pageId, conversationId, driveId: user.driveId, kind: 'watch', createdBy: 'dream',
        prompt: 'Tell me when the launch checklist moves', watch: { taskListId: pageId, targetTitles: ['Launch checklist'] },
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
      })
      .returning();

    const context = await authedContext(browser, user.sessionToken, baseURL!);
    openContexts.push(context);
    const page = await context.newPage();
    await gotoChatPage(page, user.driveId, pageId);

    await page.getByRole('tab', { name: /Settings/ }).or(page.getByRole('button', { name: /^Settings$/ })).first().click();
    await page.getByRole('button', { name: /Scheduled/ }).click();

    const panel = page.getByTestId('agent-scheduled-panel');
    const row = panel.locator(`[data-wakeup-id="${watch.id}"]`);
    await expect(row).toContainText('Tell me when the launch checklist moves');
    await expect(row).toContainText('Task list Launch checklist');
    await expect(row).toContainText('From a dream');

    await row.getByRole('button', { name: /Cancel watch/ }).click();
    await expect(panel).toContainText('Nothing scheduled');
    await expect.poll(async () => (await db.select().from(agentWakeups).where(eq(agentWakeups.id, watch.id)))[0]?.status).toBe('cancelled');
  });
});
