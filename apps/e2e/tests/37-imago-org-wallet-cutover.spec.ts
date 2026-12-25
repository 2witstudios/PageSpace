import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { wallets } from '@pagespace/db/schema/wallets';
import { createAgentPage, getBalance, getLedger, setBalance } from '../support/db';
import { addressIs, freshBrowser, hydrated, imagoPath, imagoUser, signIn, imagoAccountPath, imagoOrgPath, type ImagoUser } from '../fixtures/imago.fixture';
import { mockCallCount } from '../support/http';
import { browserGet } from '../fixtures/browser-api.fixture';
import { orgName, seedOrg, seedOrgDrive, seedOrgDriveWallet } from '../fixtures/org.fixture';

/** Native destinations and the actual first-call payer, served by production Imago on the shared origin. */
test.use({ storageState: { cookies: [], origins: [] } });
test.setTimeout(150_000);
const contexts: BrowserContext[] = [];
test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });
async function viewer(name: string): Promise<ImagoUser> {
  const user = await imagoUser(name, { currentAiProvider: 'openrouter', currentAiModel: 'e2e/stub-model' });
  await db.update(users).set({ subscriptionTier: 'pro' }).where(eq(users.id, user.id));
  await setBalance(user.id, { monthlyRemainingCents: 10_000, monthlyAllowanceCents: 10_000, topupRemainingCents: 0 });
  return user;
}
async function open(browser: Parameters<typeof freshBrowser>[0], baseURL: string, user: ImagoUser, path: string): Promise<Page> {
  const { context, page } = await freshBrowser(browser, baseURL); contexts.push(context);
  await signIn(page, user, path); await hydrated(page);
  return page;
}
async function world() {
  const user = await viewer('Native org owner');
  const org = await seedOrg({ name: orgName('Native Northwind'), ownerId: user.id });
  const driveId = await seedOrgDrive({ orgId: org.orgId, leadId: user.id, name: 'Product', visibility: 'OPEN' });
  const { walletId } = await seedOrgDriveWallet({ orgId: org.orgId, driveId });
  return { user, org, driveId, walletId };
}

test('UI-2 (partial) UI-9 (partial) a user without org memberships has Wallets and only the Create organization affordance', async ({ browser, baseURL }) => {
  const user = await viewer('Native personal owner');
  const page = await open(browser, baseURL!, user, imagoAccountPath());
  await expect(page.getByRole('link', { name: 'Organizations', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Create organization/ }).first()).toBeVisible();
  await page.getByRole('link', { name: /^Wallets/ }).first().click();
  await expect(page).toHaveURL(addressIs(imagoAccountPath('wallets')));
  await expect(page.getByRole('heading', { name: 'Wallets', exact: true })).toBeVisible();
  await expect(page.getByText('Open in classic', { exact: true })).toHaveCount(0);
});

test('UI-1 (partial) UI-2 (partial) UI-9 (partial) org hub and drive wallet destinations remain under the native shell', async ({ browser, baseURL }) => {
  const w = await world();
  const page = await open(browser, baseURL!, w.user, imagoAccountPath('organizations'));
  await page.getByRole('link').filter({ hasText: w.org.name }).click();
  await expect(page).toHaveURL(addressIs(imagoOrgPath(w.org.orgId, 'settings')));
  await expect(page.getByRole('heading', { name: 'Organization Settings', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: `Switch workspace: ${w.org.name}`, exact: true })).toBeVisible();
  for (const suffix of ['general', 'members', 'drives', 'policies', 'security', 'audit', 'billing', 'attention', 'danger']) {
    await page.goto(imagoOrgPath(w.org.orgId, `settings/${suffix}`));
    await hydrated(page);
    await expect(page.getByText('Open in classic', { exact: true })).toHaveCount(0);
    await expect(page.locator('h1')).toHaveCount(1);
  }
  await page.goto(imagoPath(w.driveId, 'settings/wallet')); await hydrated(page);
  await expect(page.getByRole('heading', { name: 'Wallet', exact: true })).toBeVisible();
  await expect(page.getByText('Product wallet', { exact: true }).first()).toBeVisible();
});

test('SPEND-1 (partial) UI-8 (partial) opening an org drive keeps the global Imago agent on its actual personal source', async ({ browser, baseURL }) => {
  const w = await world();
  const page = await open(browser, baseURL!, w.user, imagoPath(w.driveId, 'files'));
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  // The column previews the global agent's own (home) drive, never the org drive in view. Reload
  // with a listener on that preview so the quiet-UI checks below run on settled data.
  const homePreview = `/api/wallets/drives/${encodeURIComponent(w.user.homeDriveId)}`;
  const previewed = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === homePreview);
  await page.reload(); await hydrated(page);
  expect((await previewed).ok()).toBe(true);
  // One healthy personal source is nothing to choose and nothing wrong: no chip, no strip, and
  // nothing in the column names the org wallet (spend-surface D20.8).
  await expect(chat.getByLabel('Message Imago', { exact: true })).toBeVisible();
  await expect(chat.locator('header').getByTestId('spend-source-chip')).toHaveCount(0);
  await expect(chat.getByText('Product wallet')).toHaveCount(0);
  // The payer, from the server: the same preview the column reads resolves to the viewer's own wallet.
  const own = await getBalance(w.user.id);
  const preview = JSON.parse((await browserGet(page, homePreview)).body) as { options: { walletId: string }[]; resolved: { kind: string; walletId?: string } };
  expect(preview.resolved).toMatchObject({ kind: 'spend', walletId: own!.id });
  expect(preview.resolved.walletId).not.toBe(w.walletId);
  expect(preview.options.map(option => option.walletId)).not.toContain(w.walletId);
  const roster = JSON.parse((await browserGet(page, '/api/user/builtin-agents')).body) as { agents: { key: string; pageId: string | null }[] };
  const imagoId = roster.agents.find(agent => agent.key === 'imago')?.pageId;
  expect(imagoId).toBeTruthy();
  const [agent] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, imagoId!));
  expect(agent.driveId).toBe(w.user.homeDriveId);
});

test('SPEND-1 (partial) SPEND-3 (partial) UI-8 (partial) a native org agent chooses personal credits atomically before its first billed turn', async ({ browser, baseURL }) => {
  const w = await world();
  const agentId = await createAgentPage(w.driveId, w.user.id);
  await db.update(pages).set({ title: 'Native org source proof' }).where(eq(pages.id, agentId));
  const page = await open(browser, baseURL!, w.user, imagoPath(w.driveId, 'files'));
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  await chat.getByLabel('Choose agent: Imago', { exact: true }).click();
  await chat.getByRole('radiogroup', { name: 'Agent', exact: true }).getByRole('radio', { name: /^Native org source proof/ }).click();
  await expect(chat.locator('header').getByTestId('spend-source-chip')).toHaveAttribute('aria-label', /^Spending from Product wallet:/);
  const composerStrip = chat.getByRole('status', { name: 'Spending from', exact: true });
  await expect(composerStrip).toContainText('Product wallet');
  const beforeRows = await db.select().from(conversations).where(eq(conversations.contextId, agentId));
  expect(beforeRows).toEqual([]);
  await composerStrip.getByRole('button', { name: 'Change', exact: true }).click();
  const created = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/ai/page-agents/${agentId}/conversations`);
  await page.getByRole('radiogroup', { name: 'Spending source', exact: true }).getByRole('radio', { name: /Your credits/ }).click();
  const response = await created; expect(response.ok()).toBe(true);
  const own = await getBalance(w.user.id);
  expect(response.request().postDataJSON()).toEqual({ walletId: own!.id });
  const body = await response.json() as { conversationId: string };
  const [stored] = await db.select().from(conversations).where(eq(conversations.id, body.conversationId));
  expect(stored.chosenWalletId).toBe(own!.id);
  expect(await getLedger(w.user.id, 'usage')).toEqual([]);
  await expect(chat.locator('header').getByTestId('spend-source-chip')).toHaveAttribute('aria-label', /^Spending from Your credits:/);
  await expect(composerStrip).toContainText('Your credits');
  // Choosing a payer makes the conversation but not a history entry: that takes a first message.
  const listed = async () => (JSON.parse((await browserGet(page, `/api/ai/page-agents/${agentId}/conversations`)).body) as { conversations: { id: string }[] }).conversations.map(row => row.id);
  expect(await listed()).not.toContain(body.conversationId);
  const [orgBefore] = await db.select().from(wallets).where(eq(wallets.id, w.walletId));
  const input = chat.getByLabel('Message Native org source proof', { exact: true });
  await input.fill('Summarize the launch plan');
  await expect(chat.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  await input.press('Enter');
  await expect(chat.locator('[data-role="assistant"]').first()).toBeVisible({ timeout: 60_000 });
  await expect.poll(async () => (await getLedger(w.user.id, 'usage')).length, { timeout: 15_000 }).toBe(1);
  const [charge] = await getLedger(w.user.id, 'usage'); expect(charge.walletId).toBe(own!.id); expect(charge.appliedCents).toBeLessThan(0);
  const [orgAfter] = await db.select().from(wallets).where(eq(wallets.id, w.walletId));
  expect(orgAfter).toEqual(orgBefore);
  expect(await listed()).toContain(body.conversationId);
});

test('JOURNEYS-2 native failed previews pause Enter without charging and recover only after the source resolves', async ({ browser, baseURL, request }) => {
  const w = await world();
  const agentId = await createAgentPage(w.driveId, w.user.id);
  await db.update(pages).set({ title: 'Native preview refusal' }).where(eq(pages.id, agentId));
  const page = await open(browser, baseURL!, w.user, imagoPath(w.driveId, 'files'));
  let failPreview = true;
  await page.route('**/api/wallets/**', async route => {
    if (failPreview && route.request().method() === 'GET') await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Preview unavailable"}' });
    else await route.continue();
  });
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  await chat.getByLabel('Choose agent: Imago', { exact: true }).click();
  await chat.getByRole('radiogroup', { name: 'Agent', exact: true }).getByRole('radio', { name: /^Native preview refusal/ }).click();
  await expect(chat.getByText('Who pays could not be checked — sending is paused until the source is shown.')).toBeVisible();
  const input = chat.getByLabel('Message Native preview refusal', { exact: true });
  const before = await getLedger(w.user.id, 'usage');
  const callsBefore = await mockCallCount(request);
  await input.fill('Keep this unsent');
  await expect(chat.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
  await input.press('Enter');
  await expect(input).toHaveValue('Keep this unsent');
  expect(await getLedger(w.user.id, 'usage')).toEqual(before);
  expect(await mockCallCount(request), 'no model call while the payer is unknown').toBe(callsBefore);
  failPreview = false;
  await chat.getByRole('button', { name: 'Retry check', exact: true }).click();
  await expect(chat.getByRole('status', { name: 'Spending from', exact: true })).toContainText('Product wallet');
  await input.fill('Summarize the launch plan');
  await expect(chat.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  await input.press('Enter');
  const prior = new Set(before.map(row => row.id));
  await expect.poll(async () => (await getLedger(w.user.id, 'usage')).filter(row => !prior.has(row.id)).map(row => row.walletId), { timeout: 30_000 }).toEqual([w.walletId]);
});

test('JOURNEYS-2 Send shows as loading and nothing goes out until the payer is shown, then a press sends once on that payer', async ({ browser, baseURL }) => {
  const w = await world();
  const agentId = await createAgentPage(w.driveId, w.user.id);
  await db.update(pages).set({ title: 'Slow preview' }).where(eq(pages.id, agentId));
  const page = await open(browser, baseURL!, w.user, imagoPath(w.driveId, 'files'));
  let answer = () => {};
  const answered = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/wallets/**', async route => {
    if (route.request().method() === 'GET') await answered;
    await route.continue();
  });
  let turns = 0;
  page.on('request', sent => { if (sent.method() === 'POST' && new URL(sent.url()).pathname === '/api/ai/chat') turns++; });
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  await chat.getByLabel('Choose agent: Imago', { exact: true }).click();
  await chat.getByRole('radiogroup', { name: 'Agent', exact: true }).getByRole('radio', { name: /^Slow preview/ }).click();
  await expect(chat.getByRole('status', { name: 'Resolving credit source', exact: true })).toBeVisible();
  const before = new Set((await getLedger(w.user.id, 'usage')).map(row => row.id));
  const input = chat.getByLabel('Message Slow preview', { exact: true });
  await input.fill('Summarize the launch plan');
  const sendButton = chat.getByRole('button', { name: 'Send message', exact: true });
  await expect(sendButton).toHaveAttribute('aria-busy', 'true');
  await expect(sendButton).toBeDisabled();
  await input.press('Enter');
  answer();
  await expect(chat.getByRole('status', { name: 'Spending from', exact: true })).toContainText('Product wallet');
  await expect(sendButton).toBeEnabled();
  await expect(sendButton).toHaveAttribute('aria-busy', 'false');
  await expect(input).toHaveValue('Summarize the launch plan');
  expect(turns, 'an Enter from before the payer was shown sends nothing').toBe(0);
  await input.press('Enter');
  await expect.poll(async () => (await getLedger(w.user.id, 'usage')).filter(row => !before.has(row.id))
    .map(row => ({ walletId: row.walletId, status: row.consumeStatus, isCharged: (row.appliedCents ?? 0) < 0 })), { timeout: 30_000 })
    .toEqual([{ walletId: w.walletId, status: 'applied', isCharged: true }]);
  expect(turns).toBe(1);
});
