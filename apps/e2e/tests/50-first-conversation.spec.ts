import { factories } from '@pagespace/db/test/factories';
import { DEFAULT_AI_MODEL, DEFAULT_AI_PROVIDER } from '@pagespace/lib/ai/model-defaults';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { driveMembers } from '@pagespace/db/schema/members';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { restartOnboarding } from '@pagespace/lib/onboarding/restart-onboarding';
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { deleteUsers, freshBrowser, hydrated, imagoPath, pathnameIs, signIn, type ImagoUser } from '../fixtures/imago.fixture';
import { resetMock } from '../support/http';

/**
 * # The first conversation (ONB-2.1 to 2.7, 2.9, 3.1)
 *
 * A new person's first run, through the real server: the Hello screen, the first send, the agent
 * it makes, the tour, and every way out. Only the model is mocked (support/mock-openrouter.ts): it
 * is told to call `create_page`, which web then really runs. Each person has the switch on for
 * them alone, as Admin sets it; one test leaves it off.
 *
 * Screens are kept in test-results (screenshot files), for people to look at.
 *
 * ## Requires
 *
 * The topology of 31-imago-chat.spec.ts (the CI `e2e` job).
 */

test.setTimeout(120_000);
const TURN_MS = 30_000;
const MOCK = process.env.E2E_MOCK_OPENROUTER_URL ?? 'http://127.0.0.1:4998';
const HEADLINE = 'I can be anything you need me to be.';
const PHONE = { width: 390, height: 844 };

let created: string[] = [];
const contexts: BrowserContext[] = [];

test.beforeEach(async ({ request }) => {
  created = [];
  await resetMock(request);
});
test.afterEach(async ({ request }) => {
  await Promise.all(contexts.splice(0).map((context) => context.close()));
  await resetMock(request);
  await deleteUsers(created);
});

/** Someone who has never been here, with the Home their sign-up gives them. */
const newPerson = async ({ on = true, name = 'Sam Rivera' } = {}): Promise<ImagoUser> => {
  const user = await factories.createUser({
    name, emailVerified: new Date(), onboardingCompletedAt: null, currentAiProvider: DEFAULT_AI_PROVIDER, currentAiModel: DEFAULT_AI_MODEL,
  });
  created.push(user.id);
  if (on) await db.insert(featureFlagUserOverrides).values({ flagKey: 'first_conversation', userId: user.id, enabled: true, updatedAt: new Date() });
  const { driveId } = await provisionHomeDriveIfNeeded(user.id);
  return { id: user.id, name, homeDriveId: driveId };
};

const visit = async (browser: Browser, baseURL: string | undefined, user: ImagoUser, driveId = user.homeDriveId): Promise<Page> => {
  const { context, page } = await freshBrowser(browser, baseURL ?? '');
  contexts.push(context);
  await signIn(page, user, imagoPath(driveId));
  await hydrated(page);
  return page;
};

const hello = (page: Page) => page.locator('[data-hello]');
const headline = (page: Page) => page.getByRole('heading', { name: HEADLINE });
const composer = (page: Page) => page.getByLabel('Message Imago', { exact: true });
const tour = (page: Page) => page.locator('[role="dialog"][data-tour-stop]');
/** Whether the tour's outline is drawn around the agent's settings tab, where its job, tools and rules are. */
const outlinesSettings = async (page: Page) => {
  const [outline, tab] = await Promise.all([page.locator('[data-tour-outline]').boundingBox(), page.getByRole('tab', { name: /settings$/ }).boundingBox()]);
  return outline !== null && tab !== null && (['x', 'y', 'width', 'height'] as const).every((side) => Math.abs(outline[side] - tab[side]) < 2);
};
const said = (page: Page, role: 'user' | 'assistant') => page.locator(`[data-testid="chat-message"][data-role="${role}"]`);
const stateOf = async (userId: string) =>
  (await db.select({ completed: users.onboardingCompletedAt, conversation: users.onboardingConversationId }).from(users).where(eq(users.id, userId)))[0]!;
const finished = (userId: string) => expect.poll(async () => (await stateOf(userId)).completed !== null).toBe(true);

/** Keeps the screen as it stands, in light and in dark. */
const shoot = async (page: Page, info: TestInfo, name: string) => {
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // The orbs are painted on a canvas, a frame or two after the page's own colours change.
    await page.waitForTimeout(300);
    await page.screenshot({ path: info.outputPath(`${name}-${scheme}.png`), animations: 'disabled' });
  }
};

/** The model's next reply to `prompt` calls create_page; web makes the agent. */
const willMakeAgent = (page: Page, driveId: string, prompt: string) =>
  page.request.post(`${MOCK}/__next-tool`, { data: { name: 'create_page', arguments: { driveId, title: 'Quotes', type: 'AI_CHAT' }, prompt } });

const send = async (page: Page, text: string) => {
  // A message sent while a reply is still ending is queued, which is another spec's subject.
  await expect(page.getByRole('button', { name: 'Stop generating', exact: true })).toHaveCount(0, { timeout: TURN_MS });
  await expect(page.locator('[data-testid="chat-message"][aria-busy="true"]')).toHaveCount(0, { timeout: TURN_MS });
  await composer(page).fill(text);
  // Enter does nothing until Send is on: the composer waits to know which credits will pay.
  await expect(page.getByRole('complementary', { name: 'Imago', exact: true }).getByRole('button', { name: 'Send message', exact: true })).toBeEnabled({ timeout: TURN_MS });
  const [admitted] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/ai/chat', { timeout: TURN_MS }),
    composer(page).press('Enter'),
  ]);
  expect(admitted.ok(), `the message was answered ${admitted.status()}`).toBe(true);
  await expect(said(page, 'user').last()).toContainText(text, { timeout: TURN_MS });
};

test('a new person says who they need, sees the agent it makes, and takes the tour by keyboard', async ({ browser, baseURL }, info) => {
  const sam = await newPerson();
  const page = await visit(browser, baseURL, sam);
  await expect(headline(page)).toBeVisible({ timeout: TURN_MS });
  await expect(hello(page)).toContainText('Hi Sam, I’m Imago.');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // The frame is quiet: only the drive and the account can be reached.
  await expect(page.getByRole('link', { name: 'Tasks', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Account menu')).toBeVisible();
  await shoot(page, info, 'hello-desktop');

  const request = 'I need you to price landscaping jobs';
  await willMakeAgent(page, sam.homeDriveId, request);
  await send(page, request);
  const seeAgent = page.getByRole('button', { name: 'See your agent' });
  await expect(seeAgent).toBeVisible({ timeout: TURN_MS });
  await expect(page.locator('[data-first-bar]')).toContainText('Quotes');
  expect((await stateOf(sam.id)).conversation).not.toBeNull();
  // The caret goes on from the Hello screen's composer to the conversation's.
  await expect(composer(page)).toBeFocused();
  await shoot(page, info, 'agent-made-desktop');

  // A refresh comes back to the same conversation, with nothing made again.
  const before = await stateOf(sam.id);
  await page.reload();
  await hydrated(page);
  await expect(said(page, 'user')).toHaveCount(1, { timeout: TURN_MS });
  await expect(seeAgent).toBeVisible();
  expect(await stateOf(sam.id)).toEqual(before);

  await seeAgent.click();
  const titles = ['Everything is a page', 'Open an agent to change it', 'I help you build', 'Watch them work'];
  for (const [at, title] of titles.entries()) {
    await expect(tour(page).getByRole('heading', { name: title })).toBeVisible({ timeout: TURN_MS });
    await expect(tour(page)).toContainText(`${at + 1} of 4`);
    await expect(page.locator('[data-tour-outline]')).toBeVisible({ timeout: TURN_MS });
    if (at === 1) await expect.poll(() => outlinesSettings(page), { timeout: TURN_MS }).toBe(true);
    await expect(tour(page)).toBeFocused();
    await shoot(page, info, `tour-${at + 1}-desktop`);
    // From the card, the first Tab is its way on.
    await page.keyboard.press('Tab');
    await expect(tour(page).getByRole('button', { name: at === 3 ? 'Got it' : 'Next' })).toBeFocused();
    await page.keyboard.press('Enter');
  }
  await expect(tour(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${imagoPath(sam.homeDriveId, 'files')}/[a-z0-9]+$`));
  expect((await stateOf(sam.id)).completed).toBeNull();

  // The lessons: two more replies after the one that made the agent, and the first run is over.
  await send(page, 'Go on');
  await expect(said(page, 'assistant')).toHaveCount(2, { timeout: TURN_MS });
  await expect(page.locator('[data-first-bar]')).toBeVisible();
  await send(page, 'And then?');
  await finished(sam.id);
  await expect(page.locator('[data-first-bar]')).toHaveCount(0);
});

test('looking around first finishes it, and the tour is one press away', async ({ browser, baseURL }) => {
  const sam = await newPerson();
  const page = await visit(browser, baseURL, sam);
  await hello(page).getByRole('button', { name: 'Look around first' }).click();
  await finished(sam.id);
  await expect(hello(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Who can you be?' })).toBeVisible({ timeout: TURN_MS });
  await page.getByRole('button', { name: 'Show me around' }).click();
  await expect(tour(page)).toContainText('Everything is a page', { timeout: TURN_MS });
  await page.keyboard.press('Escape');
  await expect(tour(page)).toHaveCount(0);

  await page.reload();
  await hydrated(page);
  await page.getByLabel('Account menu').click();
  await expect(page.getByRole('button', { name: 'Show me around' }).last()).toBeVisible();
  await expect(hello(page)).toHaveCount(0);
});

test('a request that could not start is kept, and Try again sends it', async ({ browser, baseURL }, info) => {
  const sam = await newPerson();
  const page = await visit(browser, baseURL, sam);
  await expect(headline(page)).toBeVisible({ timeout: TURN_MS });
  let fail = true;
  await page.route('**/api/onboarding', (route) => (fail && route.request().method() === 'POST' ? route.fulfill({ status: 500, body: '{}' }) : route.continue()));
  await composer(page).fill('Plan my week');
  await composer(page).press('Enter');
  await expect(hello(page).getByRole('alert')).toContainText('nothing was made');
  await expect(composer(page)).toHaveValue('Plan my week');
  await shoot(page, info, 'failed-desktop');
  fail = false;
  await hello(page).getByRole('button', { name: 'Try again' }).click();
  await expect(said(page, 'user')).toContainText('Plan my week', { timeout: TURN_MS });
  await expect(said(page, 'assistant')).toContainText('pong', { timeout: TURN_MS });
});

test('on a phone, with reduced motion: the Hello screen holds still, and the tour is a sheet', async ({ browser, baseURL }, info) => {
  const sam = await newPerson();
  const page = await visit(browser, baseURL, sam);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize(PHONE);
  await page.reload();
  await hydrated(page);
  await expect(headline(page)).toBeVisible({ timeout: TURN_MS });
  const role = page.locator('[data-hello-showcase] h3');
  await expect(role).toHaveText('Your estimator');
  // Longer than one turn of the showcase.
  await page.waitForTimeout(4_500);
  await expect(role).toHaveText('Your estimator');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);
  await shoot(page, info, 'hello-phone');

  const request = 'I need a guide for new clients';
  await willMakeAgent(page, sam.homeDriveId, request);
  await send(page, request);
  const seeAgent = page.getByRole('button', { name: 'See your agent' });
  await expect(seeAgent).toBeVisible({ timeout: TURN_MS });
  await shoot(page, info, 'agent-made-phone');
  await seeAgent.click();
  for (const at of [1, 2, 3, 4]) {
    await expect(tour(page)).toContainText(`${at} of 4`, { timeout: TURN_MS });
    // On a phone each stop is its own screen; the picture is of the one it opens.
    await expect(page).toHaveURL(at === 2 ? new RegExp(`${imagoPath(sam.homeDriveId, 'files')}/[a-z0-9]+$`) : new RegExp(`${imagoPath(sam.homeDriveId, 'files')}$`), { timeout: TURN_MS });
    if (at === 2) await expect(page.getByRole('button', { name: 'Chat', exact: true }).or(page.getByRole('tab', { name: 'Chat', exact: true })).first()).toBeVisible({ timeout: TURN_MS });
    await expect(page.locator('[data-tour-outline]')).toBeVisible({ timeout: TURN_MS });
    if (at === 2) await expect.poll(() => outlinesSettings(page), { timeout: TURN_MS }).toBe(true);
    await shoot(page, info, `tour-${at}-phone`);
    await tour(page).getByRole('button', { name: at === 4 ? 'Got it' : 'Next' }).click();
  }
  await page.waitForURL(pathnameIs(imagoPath(sam.homeDriveId)));
  await expect(said(page, 'user')).toContainText(request);
});

test('someone added to a drive is greeted there, by whoever added them, with the agents they can open', async ({ browser, baseURL }, info) => {
  const dana = await newPerson({ on: false, name: 'Dana Oak' });
  const sam = await newPerson();
  const studio = await factories.createDrive(dana.id, { name: 'Oakfield Studio' });
  await factories.createPage(studio.id, { title: 'Studio guide', type: 'AI_CHAT' });
  await db.insert(driveMembers).values({ driveId: studio.id, userId: sam.id, role: 'ADMIN', invitedBy: dana.id, acceptedAt: new Date() });
  const page = await visit(browser, baseURL, sam, studio.id);
  await expect(page.getByRole('heading', { name: 'Hi Sam. Dana Oak added you to Oakfield Studio.' })).toBeVisible({ timeout: TURN_MS });
  await expect(hello(page)).toContainText('one agent: Studio guide');
  await shoot(page, info, 'invited-desktop');
  const desktop = page.viewportSize();
  await page.setViewportSize(PHONE);
  await expect(page.getByRole('heading', { name: 'Hi Sam. Dana Oak added you to Oakfield Studio.' })).toBeVisible({ timeout: TURN_MS });
  await shoot(page, info, 'invited-phone');
  if (desktop !== null) await page.setViewportSize(desktop);

  // The tour from here is the team's drive and its agent, and leaves the greeting for afterwards.
  await hello(page).getByRole('button', { name: 'Show me around' }).click();
  await expect(tour(page)).toContainText('1 of 4', { timeout: TURN_MS });
  await expect(page).toHaveURL(new RegExp(`${imagoPath(studio.id, 'files')}/`));
});

test('switched off, a new person gets the welcome pop-up and the Getting Started folder, as before', async ({ browser, baseURL }) => {
  const sam = await newPerson({ on: false });
  const page = await visit(browser, baseURL, sam);
  await expect(page.getByRole('dialog')).toContainText('Step 1 of 5', { timeout: TURN_MS });
  await expect(hello(page)).toHaveCount(0);
  await page.goto(imagoPath(sam.homeDriveId, 'files'));
  await expect(page.locator('[data-slot="list"]').getByText('Getting Started', { exact: true })).toBeVisible({ timeout: TURN_MS });
  await expect(page.getByText('How to build here', { exact: true })).toHaveCount(0);
});

test('an account that has been here a while gets its first run again, with everything it had', async ({ browser, baseURL }) => {
  const sam = await newPerson({ on: false });
  await db.update(users).set({ onboardingCompletedAt: new Date(), switchNoticeDismissedAt: new Date() }).where(eq(users.id, sam.id));
  const page = await visit(browser, baseURL, sam);
  await send(page, 'An older question');
  await expect(said(page, 'assistant')).toContainText('pong', { timeout: TURN_MS });

  // What Admin's "Turn on for this person" and "Start again" do.
  await db.insert(featureFlagUserOverrides).values({ flagKey: 'first_conversation', userId: sam.id, enabled: true, updatedAt: new Date() });
  await restartOnboarding(sam.id);
  await page.reload();
  await hydrated(page);
  await expect(headline(page)).toBeVisible({ timeout: TURN_MS });
  await page.goto(imagoPath(sam.homeDriveId, 'files'));
  const list = page.locator('[data-slot="list"]');
  await expect(list.getByText('How to build here', { exact: true })).toBeVisible({ timeout: TURN_MS });
  await expect(list.getByText('Getting Started', { exact: true })).toBeVisible();
});
