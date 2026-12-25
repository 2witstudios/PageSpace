import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { db } from '@pagespace/db/db';
import { and, eq, inArray, or } from '@pagespace/db/operators';
import { wallets } from '@pagespace/db/schema/wallets';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { drives, pages } from '@pagespace/db/schema/core';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { organizations } from '@pagespace/db/schema/organizations';
import { workflows } from '@pagespace/db/schema/workflows';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { conversations, messages as chatMessages } from '@pagespace/db/schema/conversations';
import { createAgentPage, getBalance, getLedger, getHolds, seedUser, type SeededUser } from '../support/db';
import { mockCallCount, resetMock } from '../support/http';
import { authedContext, sendChatMessage } from '../fixtures/chat.fixture';
import { hydrated, imagoAccountPath, imagoPath } from '../fixtures/imago.fixture';
import {
  DESKTOP_VIEWPORT,
  captureOrgEvidence,
  openDriveAgent,
  orgName,
  seedOrg,
  seedOrgDrive,
  seedOrgDriveWallet,
  sendToDriveAgent,
  visit,
  type SeededOrg,
} from '../fixtures/org.fixture';

/**
 * UI-8 in the browser (canvas page 2): the spending-from chip and its popover, the composer strip,
 * and the refusal card, for a member of a paid org working in an org drive with a drive wallet.
 * They belong to the org drive's own agents: Imago's agent spends from its person's Home drive
 * wherever it is opened (37-imago-org-wallet-cutover.spec.ts), so each journey chooses one.
 *
 * Focused scenarios retain their partial titles. The full journey below executes
 * every scenario together; canvas fidelity also needs review against the live canvas.
 *
 * The AI provider is Playwright's OpenRouter mock (support/mock-openrouter.ts); a refused call never
 * reaches it, which is the point of the refusal card.
 */

test.use({ storageState: { cookies: [], origins: [] } });
test.setTimeout(150_000);

const openContexts: BrowserContext[] = [];
test.beforeEach(async ({ request }) => {
  await resetMock(request);
});
test.afterEach(async () => {
  await Promise.all(openContexts.map((context) => context.close()));
  openContexts.length = 0;
});

interface SpendWorld {
  org: SeededOrg;
  jono: SeededUser;
  marcus: SeededUser;
  productId: string;
  walletId: string;
}

/** Paid Northwind: Jono leads Product, which has a drive wallet under the org pool; Marcus is a Member on it. */
async function seedSpendWorld(): Promise<SpendWorld> {
  const jono = await seedUser({ name: 'Jono' });
  const marcus = await seedUser({ name: 'Marcus Oyelaran' });
  const org = await seedOrg({ name: orgName(), ownerId: jono.userId, members: [{ userId: marcus.userId, role: 'MEMBER' }] });
  const productId = await seedOrgDrive({ orgId: org.orgId, leadId: jono.userId, name: 'Product', visibility: 'OPEN', orgMemberIds: [marcus.userId] });
  const { walletId } = await seedOrgDriveWallet({ orgId: org.orgId, driveId: productId });
  return { org, jono, marcus, productId, walletId };
}

async function openAs(browser: Parameters<typeof authedContext>[0], user: SeededUser, baseURL: string, interceptRequests = false): Promise<Page> {
  const context = await authedContext(browser, user.sessionToken, baseURL, interceptRequests ? { serviceWorkers: 'block' } : {});
  openContexts.push(context);
  const page = await context.newPage();
  await page.setViewportSize(DESKTOP_VIEWPORT);
  return page;
}

const AGENT = 'Product helper';

/** An agent of the Product drive that `user` may talk to. */
async function seedAgent(w: SpendWorld, user: SeededUser): Promise<string> {
  const agentId = await createAgentPage(w.productId, user.userId);
  await db.update(pages).set({ title: AGENT }).where(eq(pages.id, agentId));
  return agentId;
}

/** Who pays, above the composer: the strip names the source; it reads as refused when it can't pay. */
const spendingFrom = (chat: Locator) => chat.getByRole('status', { name: 'Spending from', exact: true });
const sourceRefused = (chat: Locator) => chat.getByRole('status', { name: 'Credit source refused', exact: true });
const spendChip = (chat: Locator) => chat.locator('header').getByTestId('spend-source-chip');
const replies = (chat: Locator) => chat.locator('[data-testid="chat-message"][data-role="assistant"]');

/** All payer legs and billing writes a refusal must leave untouched, including the org pool. */
async function financialState(w: SpendWorld) {
  const payerWallets = await db.select().from(wallets).where(or(eq(wallets.orgId, w.org.orgId), eq(wallets.userId, w.marcus.userId))).orderBy(wallets.id);
  const walletIds = payerWallets.map((wallet) => wallet.id);
  return {
    wallets: payerWallets,
    holds: await db.select().from(creditHolds).where(or(eq(creditHolds.userId, w.marcus.userId), inArray(creditHolds.walletId, walletIds))).orderBy(creditHolds.id),
    ledger: await db.select().from(creditLedger).where(or(eq(creditLedger.userId, w.marcus.userId), inArray(creditLedger.walletId, walletIds))).orderBy(creditLedger.id),
    usage: await db.select().from(aiUsageLogs).where(or(eq(aiUsageLogs.userId, w.marcus.userId), inArray(aiUsageLogs.walletId, walletIds))).orderBy(aiUsageLogs.id),
  };
}

async function expectPersonalCharge(w: SpendWorld, before: Awaited<ReturnType<typeof financialState>>) {
  const personal = await getBalance(w.marcus.userId);
  expect(personal).not.toBeNull();
  const initial = before.wallets.find((wallet) => wallet.id === personal!.id)!;
  await expect.poll(async () => (await getBalance(w.marcus.userId))!.monthlyRemainingCents, { timeout: 15_000 }).toBeLessThan(initial.monthlyRemainingCents);
  const priorLedgerIds = new Set(before.ledger.map(row => row.id));
  const usage = (await getLedger(w.marcus.userId, 'usage')).filter(row => !priorLedgerIds.has(row.id));
  expect(usage).toHaveLength(1);
  expect(usage[0].walletId).toBe(personal!.id);
  expect(usage[0].appliedCents).toBeLessThan(0);
  const after = await financialState(w);
  expect(after.wallets.filter((wallet) => wallet.orgId === w.org.orgId)).toEqual(before.wallets.filter((wallet) => wallet.orgId === w.org.orgId));
  const priorUsageIds = new Set(before.usage.map((row) => row.id));
  const newUsage = after.usage.filter((row) => !priorUsageIds.has(row.id));
  expect(newUsage.length).toBeGreaterThan(0);
  expect(newUsage.every((row) => row.walletId === personal!.id)).toBe(true);
  expect(await getHolds(w.marcus.userId)).toEqual([]);
}

interface SpendJourneyContext {
  browser: Browser;
  baseURL?: string;
  request: APIRequestContext;
}

async function chipAndPopoverJourney({ browser, baseURL }: Pick<SpendJourneyContext, 'browser' | 'baseURL'>) {
  const w = await seedSpendWorld();
  await seedAgent(w, w.marcus);
  const page = await openAs(browser, w.marcus, baseURL!);
  const chat = await openDriveAgent(page, w.productId, AGENT);

  const chip = spendChip(chat);
  await expect(chip).toBeVisible({ timeout: 30_000 });
  await expect(chip).toHaveAttribute('aria-label', /^Spending from Product wallet: ([\d,]+ credits|No cap)$/);
  // One token: a count, never the wallet's name (the name is in the popover and the label).
  await expect(chip.getByTestId('spend-source-chip-text')).toHaveText(/^([\d,]+ credits|No cap)$/);

  await chip.click();
  const popover = page.getByRole('dialog').filter({ hasText: 'Your credits' });
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('Product wallet');
  await expect(popover).toContainText(`Funded by ${w.org.name}`);
  await expect(popover).toContainText(`${w.org.name} seat`);
  await expect(popover).toContainText(`Your seat allowance from ${w.org.name}`);
  await expect(popover).toContainText('Personal balance · not billed to an organization');
  await captureOrgEvidence(page, 'spend-chip-popover');
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await captureOrgEvidence(page, 'spend-chip-canvas-overview');
}

async function pausedRefusalAndSwitchJourney({ browser, baseURL, request }: SpendJourneyContext) {
  const w = await seedSpendWorld();
  await seedAgent(w, w.marcus);
  const page = await openAs(browser, w.marcus, baseURL!);
  let chat = await openDriveAgent(page, w.productId, AGENT);

  const strip = spendingFrom(chat);
  await expect(strip).toBeVisible({ timeout: 30_000 });
  await expect(strip).toContainText(/Spending from Product wallet · ([\d,]+ credits left|No cap)/);
  await expect(strip.getByRole('button', { name: 'Change', exact: true })).toBeVisible();

  // The Owner pauses the wallet (WAL-7). Stored directly: this spec is about what the member sees.
  await db.update(wallets).set({ status: 'paused' }).where(eq(wallets.id, w.walletId));
  chat = await openDriveAgent(page, w.productId, AGENT);
  await expect(sourceRefused(chat)).toContainText('Product wallet · paused · choose another source', { timeout: 30_000 });

  // A send is refused by name, charged nothing, and the card offers the other sources.
  const before = await financialState(w);
  const callsBefore = await mockCallCount(request);
  await sendToDriveAgent(chat, AGENT, 'Summarize the launch plan');
  const card = chat.getByTestId('spend-refusal-card');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText('Product wallet is paused');
  await expect(card).toContainText('Nothing was charged.');
  await expect(card.getByRole('button', { name: new RegExp(`^${w.org.name} seat`) })).toBeVisible();
  const ownCredits = card.getByRole('button', { name: 'Your credits' });
  await expect(ownCredits).toBeVisible();
  expect(await mockCallCount(request)).toBe(callsBefore);
  expect(await financialState(w)).toEqual(before);
  await captureOrgEvidence(page, 'spend-refusal-paused');

  // Choosing a source switches THIS conversation; the person sends again and it goes through.
  await ownCredits.click();
  await expect(page.getByText('This conversation now spends from Your credits. Send your message again.')).toBeVisible();
  await sendToDriveAgent(chat, AGENT, 'Summarize the launch plan');
  await expect(replies(chat).first()).toBeVisible({ timeout: 60_000 });
  await expect(card).toHaveCount(0);
  expect(await mockCallCount(request)).toBe(callsBefore + 1);
  await expectPersonalCharge(w, before);
}

/**
 * A chat with Imago started in an org drive's Console is on the person's own Imago page, in the Home
 * they get here if they have none, and spends from the wallets of that Home. It is saved when the
 * session starts; nothing is sent or charged, and it is in nobody's history, until the first message.
 */
async function freshGlobalChoiceJourney({ browser, baseURL, request }: SpendJourneyContext) {
  const w = await seedSpendWorld();
  const page = await openAs(browser, w.marcus, baseURL!);
  await visit(page, imagoPath(w.productId, 'agents'));
  await page.getByRole('region', { name: 'Console: sessions', exact: true }).getByRole('button', { name: 'New session', exact: true }).click();
  await page.getByRole('option', { name: 'Imago', exact: true }).click();
  await page.getByRole('textbox', { name: 'Session name', exact: true }).press('Enter');
  const globalChat = page.getByTestId('session-panes').getByTestId('session-chat');
  await expect(globalChat).toBeVisible({ timeout: 30_000 });
  const drafts = await db.select().from(conversations).where(eq(conversations.userId, w.marcus.userId));
  expect(drafts).toHaveLength(1);
  const draftId = drafts[0].id;
  const [imago] = await db.select().from(userBuiltinAgents).where(eq(userBuiltinAgents.userId, w.marcus.userId));
  const onImagoPage = { userId: w.marcus.userId, type: 'page', contextId: imago.pageId };
  expect(drafts[0]).toMatchObject({ ...onImagoPage, chosenWalletId: null });
  // A wallet for their Home gives them two sources to choose from.
  const [home] = await db.select().from(drives).where(and(eq(drives.ownerId, w.marcus.userId), eq(drives.kind, 'HOME')));
  const own = await getBalance(w.marcus.userId);
  await db.insert(wallets).values({ userId: w.marcus.userId, subjectType: 'drive', subjectId: home.id, parentWalletId: own!.id, monthlyAllowanceCents: 1000, defaultSpendSource: 'drive_wallet' });
  await page.reload();
  const strip = globalChat.getByTestId('composer-spend-strip');
  await expect(strip).toContainText('Spending from Home wallet', { timeout: 30_000 });
  const before = await financialState(w);
  const callsBefore = await mockCallCount(request);

  await strip.getByRole('button', { name: 'Change', exact: true }).click();
  const choices = page.getByRole('radiogroup', { name: 'Spending source', exact: true });
  await choices.getByRole('radio', { name: /^Your credits/ }).click();
  await expect(strip).toContainText('Spending from Your credits');
  await expect(choices).toHaveCount(0);
  const personal = await getBalance(w.marcus.userId);
  const [draft] = await db.select().from(conversations).where(eq(conversations.id, draftId));
  expect(draft).toMatchObject({ ...onImagoPage, chosenWalletId: personal!.id });
  expect(await db.select({ id: chatMessages.id }).from(chatMessages).where(eq(chatMessages.conversationId, draftId))).toEqual([]);
  const inHistory = async () => {
    const history = await page.request.get(`/api/ai/page-agents/${imago.pageId}/conversations`);
    expect(history.ok()).toBe(true);
    return ((await history.json()) as { conversations: { id: string }[] }).conversations.some((row) => row.id === draftId);
  };
  expect(await inHistory()).toBe(false);
  expect(await mockCallCount(request)).toBe(callsBefore);
  expect(await financialState(w)).toEqual(before);
  await captureOrgEvidence(page, 'fresh-global-draft-own-choice');

  await sendChatMessage(globalChat, 'Summarize the launch plan');
  await expect(replies(globalChat).first()).toBeVisible({ timeout: 60_000 });
  expect(await mockCallCount(request)).toBe(callsBefore + 1);
  await expectPersonalCharge(w, before);
  expect(await inHistory()).toBe(true);
  await captureOrgEvidence(page, 'fresh-global-draft-first-reply');
}

async function personalFallbackJourney({ browser, baseURL, request }: SpendJourneyContext, unavailableSource: 'paused' | 'empty') {
  const w = await seedSpendWorld();
  await db.update(organizations).set({ policies: { walletFallback: 'own_credits' } }).where(eq(organizations.id, w.org.orgId));
  await db.update(wallets).set({
    status: unavailableSource === 'paused' ? 'paused' : 'active',
    ...(unavailableSource === 'empty' ? { monthlyAllowanceCents: 0 } : {}),
    fallbackRule: 'own_credits',
  }).where(eq(wallets.id, w.walletId));
  await seedAgent(w, w.marcus);
  const page = await openAs(browser, w.marcus, baseURL!);
  const chat = await openDriveAgent(page, w.productId, AGENT);
  await expect(spendingFrom(chat)).toContainText('Spending from Your credits');
  await expect(spendingFrom(chat)).toContainText('Product wallet cannot cover this');
  await expect(spendChip(chat)).toHaveAttribute('aria-label', /^Spending from Your credits:/);
  const before = await financialState(w);
  await sendToDriveAgent(chat, AGENT, 'Summarize the launch plan');
  const fallbackNotice = chat.getByRole('status').filter({ hasText: "Used your own credits because Product wallet couldn't cover this." });
  await expect(fallbackNotice).toBeVisible({ timeout: 60_000 });
  await expect(fallbackNotice.getByRole('button', { name: 'Change' })).toBeVisible();
  await expect(replies(chat).first()).toBeVisible();
  expect(await mockCallCount(request)).toBe(1);
  await expectPersonalCharge(w, before);
  await captureOrgEvidence(page, `spend-fallback-${unavailableSource}`);
}

async function automationStatesJourney({ browser, baseURL }: Pick<SpendJourneyContext, 'browser' | 'baseURL'>) {
  const w = await seedSpendWorld();
  const agentPageId = await createAgentPage(w.productId, w.jono.userId);
  const [scheduled, departed] = await db.insert(workflows).values([
    { driveId: w.productId, createdBy: w.jono.userId, name: 'Weekly digest', agentPageId, prompt: 'Summarize', cronExpression: '0 9 * * 1', isEnabled: true },
    { driveId: w.productId, createdBy: null, name: 'Departed creator digest', agentPageId, prompt: 'Summarize', cronExpression: '0 9 * * 1', isEnabled: false, ownerLeftAt: new Date() },
  ]).returning({ id: workflows.id });
  await db.insert(workflowRuns).values({ workflowId: scheduled.id, sourceTable: 'cron', status: 'cancelled', error: 'AI credit gate denied: source_refused (drive_wallet_empty)', endedAt: new Date() });
  const page = await openAs(browser, w.jono, baseURL!);
  await visit(page, imagoPath(w.productId, 'workflows/view'));
  const list = page.getByRole('region', { name: 'Workflows', exact: true }).first();
  const scheduledRow = list.getByRole('link', { name: /^Weekly digest/ });
  await expect(scheduledRow).toContainText('Skipped');
  await scheduledRow.click();
  const screen = page.locator('[data-slot="object"]');
  await expect(screen.getByRole('heading', { name: 'Weekly digest' })).toBeVisible();
  await expect(screen.getByTestId('automation-spends-as')).toContainText('Created by Jono');
  await screen.getByText('As Jono', { exact: true }).hover();
  const spendDetail = page.getByRole('tooltip');
  await expect(spendDetail).toContainText('Each scheduled run spends only Product wallet, as Jono under their caps');
  await expect(spendDetail).toContainText("never falls back to anyone's own credits");
  await expect(spendDetail).toContainText('A channel mention or a manual Run counts against whoever triggered it.');
  await expect(screen.getByRole('region', { name: 'Last run', exact: true })).toContainText('Skipped: Product wallet was empty.');
  await captureOrgEvidence(page, 'workflow-spend-states');
  await list.getByRole('link', { name: /^Departed creator digest/ }).click();
  await expect(screen.getByRole('heading', { name: 'Departed creator digest' })).toBeVisible();
  await expect(screen.getByTestId('automation-owner-left')).toContainText('Disabled until an org Owner or Admin reassigns or deletes it.');
  const enabled = screen.getByRole('switch', { name: 'Enabled' });
  await expect(enabled).toBeDisabled();
  await expect(enabled).toHaveAttribute('aria-checked', 'false');
  await expect(screen.getByRole('button', { name: 'Run workflow' })).toBeDisabled();
  expect((await db.select().from(workflowRuns).where(eq(workflowRuns.workflowId, departed.id)))).toEqual([]);
  await captureOrgEvidence(page, 'workflow-departed-owner');
}

test.describe('UI-8 (partial) the spend surfaces for a member in an org drive', () => {
  test('UI-8 (partial) the header chip names the drive wallet in one short token, and its popover lists every source with who funds it', async ({ browser, baseURL }) => {
    await chipAndPopoverJourney({ browser, baseURL });
  });

  test('UI-8 (partial) the composer strip names the source before the first message, turns to "paused" when the drive wallet is, and the refusal card offers the other sources; choosing one lets the message through', async ({ browser, baseURL, request }) => {
    await pausedRefusalAndSwitchJourney({ browser, baseURL, request });
  });

  test('SPEND-2 (partial) SPEND-3 (partial) a fresh global draft chooses its wallet before the first message, remains out of history until sent, and charges the chosen personal wallet', async ({ browser, baseURL, request }) => {
    await freshGlobalChoiceJourney({ browser, baseURL, request });
  });

  for (const unavailableSource of ['paused', 'empty'] as const) {
    test(`UI-8 (partial) an allowed ${unavailableSource}-wallet fallback discloses personal spend in the strip, chip and reply and charges only that wallet`, async ({ browser, baseURL, request }) => {
      await personalFallbackJourney({ browser, baseURL, request }, unavailableSource);
    });
  }

  test('UI-8 (partial) persisted scheduled-workflow states show the creator and wallet, explain a skipped run and disable a departed creator', async ({ browser, baseURL }) => {
    await automationStatesJourney({ browser, baseURL });
  });

});

// New org/user fixtures and closed contexts isolate each provider and money baseline.
test('UI-8 Spending-from chip and popover, composer strip, refusal card, automation state per canvas page 2', async ({ browser, baseURL, request }) => {
  const context = { browser, baseURL, request };
  const isolatedStep = async (name: string, journey: () => Promise<void>) => {
    await test.step(name, async () => {
      await resetMock(request);
      try {
        await journey();
      } finally {
        await Promise.all(openContexts.splice(0).map(browserContext => browserContext.close()));
      }
    });
  };
  await isolatedStep('Chip and every funded source in the popover', () => chipAndPopoverJourney(context));
  await isolatedStep('Composer, paused refusal, source switch and personal charge', () => pausedRefusalAndSwitchJourney(context));
  await isolatedStep('Fresh global source choice before the first charged turn', () => freshGlobalChoiceJourney(context));
  await isolatedStep('Paused wallet fallback disclosed in composer, chip and reply', () => personalFallbackJourney(context, 'paused'));
  await isolatedStep('Empty wallet fallback disclosed in composer, chip and reply', () => personalFallbackJourney(context, 'empty'));
  await isolatedStep('Automation creator, wallet, skipped run and departed owner', () => automationStatesJourney(context));
});

test('JOURNEYS-1 the visible absolute global switch survives reload and charges personal credits on an org conversation', async ({ browser, baseURL }) => {
  const w = await seedSpendWorld();
  await seedAgent(w, w.marcus);
  const page = await openAs(browser, w.marcus, baseURL!);
  await visit(page, imagoAccountPath('wallets'));
  const absolute = page.getByRole('switch', { name: 'Always my own credits, globally', exact: true });
  await expect(absolute).toBeEnabled();
  await absolute.click();
  await expect(absolute).toBeChecked();
  await page.reload();
  await hydrated(page);
  await expect(absolute).toBeChecked();
  const chat = await openDriveAgent(page, w.productId, AGENT);
  await expect(spendChip(chat)).toHaveAttribute('aria-label', /^Spending from Your credits:/);
  const before = await financialState(w);
  await sendToDriveAgent(chat, AGENT, 'Summarize the launch plan');
  await expectPersonalCharge(w, before);
});

/**
 * Two windows on one conversation the drive wallet has already paid a turn of: Imago gives a new
 * chat no row until it is sent to, so there is nothing for two windows to share before that.
 */
async function twoWindowsOnOneConversation({ browser, baseURL }: Pick<SpendJourneyContext, 'browser' | 'baseURL'>) {
  const w = await seedSpendWorld();
  const agentId = await seedAgent(w, w.marcus);
  const first = await openAs(browser, w.marcus, baseURL!);
  const firstChat = await openDriveAgent(first, w.productId, AGENT);
  await expect(spendingFrom(firstChat)).toContainText('Product wallet');
  await sendToDriveAgent(firstChat, AGENT, 'Start the launch plan');
  await expect(replies(firstChat)).toHaveCount(1, { timeout: 60_000 });
  await expect.poll(async () => (await getLedger(w.marcus.userId, 'usage')).map((row) => row.walletId), { timeout: 15_000 }).toEqual([w.walletId]);
  await expect.poll(async () => (await getHolds(w.marcus.userId)).length).toBe(0);
  const rows = await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.contextId, agentId));
  expect(rows).toHaveLength(1);

  const second = await openAs(browser, w.marcus, baseURL!, true);
  const secondChat = await openDriveAgent(second, w.productId, AGENT);
  await expect(secondChat.getByText('Start the launch plan', { exact: true })).toBeVisible();
  await expect(spendChip(secondChat)).toHaveAttribute('aria-label', /^Spending from Product wallet:/);
  /** The first window moves the conversation to the person's own credits, from its chip. */
  const switchToOwnCredits = async () => {
    await spendChip(firstChat).click();
    await first.getByRole('radiogroup', { name: 'Spending source', exact: true }).getByRole('radio', { name: /^Your credits/ }).click();
    await expect(spendChip(firstChat)).toHaveAttribute('aria-label', /^Spending from Your credits:/);
  };
  return { w, conversationId: rows[0].id, second, secondChat, switchToOwnCredits };
}

test('JOURNEYS-3 two independent windows show the persisted source change before the second window charges it', async ({ browser, baseURL }) => {
  const { w, conversationId, secondChat, switchToOwnCredits } = await twoWindowsOnOneConversation({ browser, baseURL });
  await switchToOwnCredits();
  // No reload or focus-based refetch: the preference announcement must reach this window.
  await expect(spendChip(secondChat)).toHaveAttribute('aria-label', /^Spending from Your credits:/, { timeout: 15_000 });
  const before = await financialState(w);
  const sent = secondChat.page().waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/ai/chat');
  await sendToDriveAgent(secondChat, AGENT, 'Summarize the launch plan');
  expect((await sent).postDataJSON()).toMatchObject({ conversationId });
  await expectPersonalCharge(w, before);
});

test('JOURNEYS-2 JOURNEYS-3 a failed cross-window refresh withholds the cached payer and blocks sending until retry', async ({ browser, baseURL, request }) => {
  const { w, second, secondChat, switchToOwnCredits } = await twoWindowsOnOneConversation({ browser, baseURL });
  let failPreview = true;
  let refusedPreviews = 0;
  await second.route('**/api/wallets/**', async route => {
    if (failPreview && route.request().method() === 'GET') {
      refusedPreviews += 1;
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Preview unavailable"}' });
    } else await route.continue();
  });
  await switchToOwnCredits();
  await expect(secondChat.getByRole('status', { name: 'Credit source could not be checked', exact: true })).toBeVisible({ timeout: 15_000 });
  expect(refusedPreviews).toBeGreaterThan(0);
  await expect(spendingFrom(secondChat)).toHaveCount(0);
  await expect(spendChip(secondChat)).toHaveCount(0);
  const before = await financialState(w);
  const callsBefore = await mockCallCount(request);
  const input = secondChat.getByLabel(`Message ${AGENT}`, { exact: true });
  for (const unsent of ['Do not charge an undisclosed replacement payer', '/btw Do not bypass an unresolved payer']) {
    await input.fill(unsent);
    await expect(secondChat.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
    await input.press('Enter');
    await expect(input).toHaveValue(unsent);
    expect(await financialState(w)).toEqual(before);
    expect(await mockCallCount(request)).toBe(callsBefore);
  }
  failPreview = false;
  await secondChat.getByRole('button', { name: 'Retry check', exact: true }).click();
  await expect(spendChip(secondChat)).toHaveAttribute('aria-label', /^Spending from Your credits:/);
  await sendToDriveAgent(secondChat, AGENT, 'Summarize the launch plan');
  await expectPersonalCharge(w, before);
});
