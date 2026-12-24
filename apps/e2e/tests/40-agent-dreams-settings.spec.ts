import { test, expect, type BrowserContext } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { seedUser } from '../support/db';
import { authedContext, gotoChatPage } from '../fixtures/chat.fixture';

/**
 * SLP-3.1 / SLP-3.4: an agent's Dreams settings on the production build.
 *
 * The owner opens the agent's settings, goes to Dreams, reads what dreaming
 * does and that it uses credits, turns Dreaming on and saves — and it is still
 * on after a reload (stored through PATCH /api/pages/:id/agent-config). The
 * Dreams section offers Dream now; pressed on an agent with nothing new to
 * review, it says so (skipped before any model call, so the stub model is not
 * involved) and the section shows that dream.
 */

test.use({ storageState: { cookies: [], origins: [] } });
test.setTimeout(120_000);

const openContexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(openContexts.map((context) => context.close()));
  openContexts.length = 0;
});

test('the owner turns Dreaming on, it persists, and Dream now reports its outcome', async ({ browser, baseURL }) => {
  const owner = await seedUser({ name: 'Dreamer' });
  const agent = await factories.createPage(owner.driveId, { type: 'AI_CHAT', title: 'Night Owl', content: '' });

  const context = await authedContext(browser, owner.sessionToken, baseURL!);
  openContexts.push(context);
  const page = await context.newPage();

  await gotoChatPage(page, owner.driveId, agent.id);
  await page.getByRole('tab', { name: 'Night Owl settings' }).click();
  await page.getByRole('navigation', { name: 'Agent settings' }).getByRole('button', { name: /^Dreams/ }).click();

  await expect(page.getByText(/tidies its Agent Memory and writes a dream journal/)).toBeVisible();
  await expect(page.getByText(/Dreams use your AI credits/)).toBeVisible();

  const toggle = page.getByRole('switch', { name: 'Dreaming' });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  const saved = page.waitForResponse((response) =>
    response.request().method() === 'PATCH' && new URL(response.url()).pathname === `/api/pages/${agent.id}/agent-config`);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await saved).ok()).toBe(true);

  // The address keeps the open section, so a reload comes back to it.
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Dreaming' })).toBeChecked();

  await expect(page.getByText('No dreams yet.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Dream now' }).click();
  await expect(page.getByText('Nothing new to dream about since the last dream.').first()).toBeVisible();
  await expect(page.getByText('Skipped')).toBeVisible();
});
