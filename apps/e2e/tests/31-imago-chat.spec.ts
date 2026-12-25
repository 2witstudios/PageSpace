import { factories } from '@pagespace/db/test/factories';
import { DEFAULT_AI_PROVIDER, DEFAULT_AI_MODEL } from '@pagespace/lib/ai/model-defaults';
import { test, expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
import {
  addressIs,
  deleteUsers,
  freshBrowser,
  hydrated,
  imagoAllDrivesPath,
  imagoDmPath,
  imagoHomePath,
  imagoPath,
  imagoUser,
  shell,
  signIn,
  type ImagoUser,
} from '../fixtures/imago.fixture';
import { mockStreams, releaseStreams, resetMock, setStreamConfig } from '../support/http';

/**
 * # Chat in imago, end to end (IMG-6.6)
 *
 * One user signs in through the real magic-link route and talks to their Imago agent in the
 * shell. Web, realtime, imago (its production build behind the e2e proxy) and Postgres are
 * real; only the model is mocked: web's OpenRouter provider points at Playwright's mock
 * (support/mock-openrouter.ts), whose pacing the spec sets per test. A send therefore travels
 * the composer → POST /api/ai/chat → page-chat turn → provider → mock, and the reply comes
 * back as web's UI message stream into the pane; the stored thread is read back from
 * /api/ai/page-agents/[agentId]/conversations after a reload.
 *
 * The user is created as factories.createUser makes one (provider zai, the default, which web
 * serves through OpenRouter's managed key and base URL), with the Home drive and Imago agents
 * that sign-in provisions. No conversation or message is seeded: every one is made by a send.
 *
 * ## Requires
 *
 * The topology of 27-imago-shell.spec.ts (the CI `e2e` job), with web started on
 * OPENROUTER_DEFAULT_API_KEY and OPENROUTER_BASE_URL pointing at the mock.
 *
 * ## Same document
 *
 * Draft and history claims are about the shell, not about a page load, so each of those tests
 * writes a probe onto `window` and requires it at the end: a reload or a document navigation
 * drops it.
 */

type Probed = Window & { __probe?: string };

// A send does real work before the provider call (context, writes, provisioning checks), and
// web may compile a route on first use; per-assertion ceilings below fail first.
test.setTimeout(120_000);

const TURN_MS = 30_000;

const rail = (page: Page) => page.getByRole('navigation', { name: 'Sections' });
const railLink = (page: Page, name: string) => rail(page).getByRole('link', { name, exact: true });
const chat = (page: Page) => page.getByRole('complementary', { name: 'Imago', exact: true });
const composer = (page: Page) => chat(page).getByLabel('Message Imago', { exact: true });
const sendButton = (page: Page) => chat(page).getByRole('button', { name: 'Send message', exact: true });
const stopButton = (page: Page) => chat(page).getByRole('button', { name: 'Stop generating', exact: true });
/**
 * The message menu that is open now. Radix keeps a closed menu mounted (data-state="closed") for its
 * exit animation, so a page-wide lookup can briefly see two.
 */
const openMenu = (page: Page) => page.locator('[role="menu"][data-state="open"]');
const said = (page: Page, role: 'user' | 'assistant') => chat(page).locator(`[data-testid="chat-message"][data-role="${role}"]`);
/**
 * The empty chat home: Imago greets with its Home line and suggestions in place of the old
 * "Start a conversation" text, and no message (the viewer's or Imago's) is in the thread yet.
 */
const expectEmptyChat = async (page: Page): Promise<void> => {
  await expect(chat(page).getByRole('button', { name: 'Plan today', exact: true })).toBeVisible();
  await expect(chat(page).locator('[data-testid="chat-message"]')).toHaveCount(0);
};

const history = (page: Page) => page.locator('[data-slot="list"]').getByRole('region', { name: 'Chat history' });
// A row's name is its title then its time ("Alpha question now"), so match the title as the name's start.
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const historyRow = (page: Page, title: string) => history(page).getByRole('button', { name: new RegExp(`^${escapeRegExp(title)}`) });

const tagDocument = (page: Page) =>
  page.evaluate(() => {
    (window as Probed).__probe = 'same document';
  });
const probeOf = (page: Page) => page.evaluate(() => (window as Probed).__probe ?? null);

/**
 * The chat ready for a prompt: hydrated, and the agent's conversations listed (until then the
 * pane does not know which conversation is latest, and Send stays off).
 */
const ready = async (page: Page): Promise<void> => {
  await hydrated(page);
  // The lists are server reads: allowed a turn's ceiling, since a cold server compiles a route first.
  await expect(history(page).getByRole('status')).toHaveCount(0, { timeout: TURN_MS });
  await expect(chat(page).getByTestId('session-chat-loading')).toHaveCount(0, { timeout: TURN_MS });
  await expect(composer(page)).toBeEditable({ timeout: TURN_MS });
};

const ask = async (page: Page, prompt: string, sendWith: 'enter' | 'button' = 'enter'): Promise<void> => {
  await composer(page).fill(prompt);
  await expect(composer(page)).toHaveValue(prompt);
  await expect(sendButton(page)).toBeEnabled();
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/ai/chat', { timeout: TURN_MS }),
    sendWith === 'enter' ? composer(page).press('Enter') : sendButton(page).click(),
  ]);
  expect(response.ok(), `Chat admission returned ${response.status()}`).toBe(true);
  await expect(composer(page)).toHaveValue('');
};

/** The turn has ended in the pane: no reply is busy and Send stands where Stop was. */
const turnEnded = async (page: Page): Promise<void> => {
  await expect(stopButton(page)).toHaveCount(0, { timeout: TURN_MS });
  await expect(chat(page).locator('[data-testid="chat-message"][aria-busy="true"]')).toHaveCount(0);
};

let user: ImagoUser;
let created: string[] = [];
const contexts: BrowserContext[] = [];

test.beforeEach(async ({ request }) => {
  await resetMock(request);
  user = await imagoUser(`Ada ${Math.random().toString(36).slice(2, 8)}`, { currentAiProvider: DEFAULT_AI_PROVIDER, currentAiModel: DEFAULT_AI_MODEL });
  created = [user.id];
});

// In teardown, not inline, so a failing assertion never leaks a browser, a held stream or a row.
test.afterEach(async ({ request }) => {
  await Promise.all(contexts.splice(0).map((context) => context.close()));
  await resetMock(request);
  await deleteUsers(created);
});

/** The user's own browser, signed in through the magic-link verify route and landed on `next`. */
const signedIn = async (
  browser: Parameters<typeof freshBrowser>[0],
  baseURL: string | undefined,
  next: string,
): Promise<Page> => {
  const { context, page } = await freshBrowser(browser, baseURL ?? '');
  contexts.push(context);
  await signIn(page, user, next);
  return page;
};

test('a prompt streams its reply in, and both are there after a reload', async ({ browser, baseURL, request }) => {
  // 12 chunks, 250 ms apart: a three-second window to watch the reply grow.
  await setStreamConfig(request, { mode: 'slow', chunks: 12, intervalMs: 250 });
  const home = imagoPath(user.homeDriveId);
  const page = await signedIn(browser, baseURL, home);
  await ready(page);
  await expectEmptyChat(page);

  await ask(page, 'What ships in October?');

  // The prompt is the viewer's card at once; the reply is live at the model and in the pane.
  await expect(said(page, 'user')).toHaveText(/What ships in October\?/);
  await expect.poll(() => mockStreams(request).then((streams) => streams.open), { timeout: TURN_MS }).toBe(1);
  const reply = said(page, 'assistant');
  await expect(reply).toHaveAttribute('aria-busy', 'true');
  await expect(stopButton(page)).toBeVisible();

  // Streamed, not delivered whole: the same reply holds an early chunk before the last one.
  await expect(reply).toContainText('chunk-0');
  expect(await reply.textContent(), 'the reply arrived whole').not.toContain('chunk-11');
  await expect(reply).toContainText('chunk-11', { timeout: TURN_MS });
  await turnEnded(page);
  await expect(reply).toContainText(/chunk-0 chunk-1 .*chunk-11/);

  // The conversation is in the history under Today, named for its first prompt.
  await expect(historyRow(page, 'What ships in October?')).toHaveAttribute('aria-current', 'page');

  // A reload reads both back from the stored thread.
  await page.reload();
  await ready(page);
  await expect(said(page, 'user')).toHaveText(/What ships in October\?/);
  await expect(said(page, 'assistant')).toContainText(/chunk-0 chunk-1 .*chunk-11/);
  await expect(said(page, 'assistant')).not.toHaveAttribute('aria-busy', 'true');
  await expect(historyRow(page, 'What ships in October?')).toBeVisible();
});

test('Stop mid-stream keeps the partial reply, after a reload too', async ({ browser, baseURL, request }) => {
  // Held: the model sends its first chunk and nothing more until released or hung up on.
  await setStreamConfig(request, { mode: 'held' });
  const page = await signedIn(browser, baseURL, imagoPath(user.homeDriveId));
  await ready(page);

  await ask(page, 'Write me a long essay');
  await expect.poll(() => mockStreams(request).then((streams) => streams.held), { timeout: TURN_MS }).toBe(1);
  const reply = said(page, 'assistant');
  await expect(reply).toContainText('chunk-0');

  await stopButton(page).click();

  // The generation is over at the model: web hung up on it rather than letting it finish.
  await expect.poll(() => mockStreams(request).then((streams) => streams.open), { timeout: TURN_MS }).toBe(0);
  await turnEnded(page);
  await expect(reply).toContainText('chunk-0');
  await expect(chat(page).getByRole('alert')).toHaveCount(0);

  // Nothing is left at the model to finish the reply: a release finds no held stream (a
  // generation web kept, or one a retry opened after Stop, would be released here and its
  // chunk-1… stored into the reply, which the reload below would show).
  expect(await releaseStreams(request), 'held streams still open after Stop').toBe(0);
  await expect(sendButton(page)).toBeVisible();

  // The partial reply was stored as it stood.
  await page.reload();
  await ready(page);
  await expect(said(page, 'user')).toHaveText(/Write me a long essay/);
  await expect(said(page, 'assistant')).toContainText('chunk-0');
  expect(await said(page, 'assistant').textContent()).not.toContain('chunk-1');
});

test('a typed draft survives chat → files → chat, with the caret back in the composer', async ({
  browser,
  baseURL,
}) => {
  const chatPath = imagoAllDrivesPath(user.homeDriveId);
  const files = imagoAllDrivesPath(user.homeDriveId, 'files');
  const page = await signedIn(browser, baseURL, imagoPath(user.homeDriveId));
  await page.goto(imagoHomePath);
  await page.waitForURL(addressIs(chatPath));
  await ready(page);
  await tagDocument(page);

  await composer(page).fill('Half a thought about the roadmap');

  await railLink(page, 'Pages').click();
  await page.waitForURL(addressIs(files));
  await expect(page.locator('[data-section]')).toHaveAttribute('data-section', 'files');
  // The rail link took focus with the click: nothing has put it back yet.
  await expect(composer(page)).not.toBeFocused();

  await railLink(page, 'Chat').click();
  await page.waitForURL(addressIs(chatPath));
  await expect(page.locator('[data-section]')).toHaveAttribute('data-section', 'chat');
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveValue('Half a thought about the roadmap');

  // Typing goes straight on from where it was: the caret is in the field, not merely on it.
  await page.keyboard.type(', continued');
  await expect(composer(page)).toHaveValue('Half a thought about the roadmap, continued');

  // Back to the chat under the ⌘K palette: the palette keeps the caret, nothing moves it behind the modal.
  await railLink(page, 'Pages').click();
  await page.waitForURL(addressIs(files));
  await page.keyboard.press('ControlOrMeta+k');
  const search = page.getByRole('dialog', { name: 'Search' }).getByRole('combobox');
  await expect(search).toBeFocused();
  await page.goBack();
  await page.waitForURL(addressIs(chatPath));
  await expect(page.locator('[data-section]')).toHaveAttribute('data-section', 'chat');
  await expect(search).toBeFocused();
  await expect(composer(page)).not.toBeFocused();
  expect(await probeOf(page), 'the page reloaded').toBe('same document');
});

test('a message’s actions are a right-click away, and an edit made there is stored', async ({ browser, baseURL }) => {
  const page = await signedIn(browser, baseURL, imagoPath(user.homeDriveId));
  await ready(page);
  await ask(page, 'Draft the agenda');
  await turnEnded(page);
  await expect(said(page, 'assistant')).toHaveText(/pong/);

  // The viewer's own words: a bubble with no name over it, and no buttons on screen.
  const mine = said(page, 'user');
  await expect(mine.getByTestId('message-sender')).toHaveCount(0);
  await expect(mine.getByRole('button')).toHaveCount(0);

  // A reply's menu: Copy, Edit (as the old buttons offered) and Retry.
  await said(page, 'assistant').getByText(/pong/).click({ button: 'right' });
  await expect(openMenu(page).getByTestId('message-copy')).toBeVisible();
  await expect(openMenu(page).getByTestId('message-edit')).toBeVisible();
  await expect(openMenu(page).getByTestId('message-retry')).toBeVisible();
  await page.keyboard.press('Escape');
  // Escape closes it. A closed menu stays mounted through its exit animation, so wait for it to go
  // before opening the next one; every lookup below reads the open menu only.
  await expect(page.getByRole('menu')).toHaveCount(0);

  // The viewer's message: its time, Copy, Edit and Delete; Edit opens the editor in place.
  await mine.getByText('Draft the agenda', { exact: true }).click({ button: 'right' });
  await expect(openMenu(page).getByTestId('message-time')).toBeVisible();
  await expect(openMenu(page).getByTestId('message-delete')).toBeVisible();
  await openMenu(page).getByTestId('message-edit').click();
  const editor = mine.getByRole('textbox');
  await editor.fill('Draft the agenda for Monday');
  const saved = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().includes('/messages/'));
  await mine.getByRole('button', { name: 'Save' }).click();
  expect((await saved).ok()).toBe(true);
  await expect(mine).toHaveText(/Draft the agenda for Monday/);

  // Stored: after a reload the edit reads back, still the viewer's own (no name), marked edited.
  await page.reload();
  await ready(page);
  await expect(said(page, 'user')).toHaveText(/Draft the agenda for Monday/);
  await expect(said(page, 'user').getByTestId('message-sender')).toHaveCount(0);
  await said(page, 'user').getByText('Draft the agenda for Monday', { exact: true }).click({ button: 'right' });
  await expect(openMenu(page).getByTestId('message-time')).toHaveText(/· edited/);
});

test('the history switches between two conversations', async ({ browser, baseURL }) => {
  const page = await signedIn(browser, baseURL, imagoPath(user.homeDriveId));
  await ready(page);
  await tagDocument(page);

  // Two conversations, each made by a send: the first, then New chat and the second.
  await ask(page, 'Alpha question');
  await turnEnded(page);
  await expect(said(page, 'assistant')).toHaveText(/pong/);
  await expect(historyRow(page, 'Alpha question')).toHaveAttribute('aria-current', 'page');

  await history(page).getByRole('button', { name: 'New chat' }).click();
  await expectEmptyChat(page);
  await ask(page, 'Beta question');
  await turnEnded(page);
  await expect(historyRow(page, 'Beta question')).toHaveAttribute('aria-current', 'page');
  await expect(historyRow(page, 'Alpha question')).not.toHaveAttribute('aria-current', 'page');

  const showing = async (prompt: string, other: string) => {
    await expect(historyRow(page, prompt)).toHaveAttribute('aria-current', 'page');
    await expect(historyRow(page, other)).not.toHaveAttribute('aria-current', 'page');
    await expect(said(page, 'user')).toHaveText(new RegExp(prompt));
    await expect(said(page, 'assistant')).toHaveText(/pong/);
  };

  await historyRow(page, 'Alpha question').click();
  await showing('Alpha question', 'Beta question');
  await historyRow(page, 'Beta question').click();
  await showing('Beta question', 'Alpha question');

  // A send goes to the conversation shown, not to the one last sent into.
  await historyRow(page, 'Alpha question').click();
  await showing('Alpha question', 'Beta question');
  await ask(page, 'Alpha follow-up');
  await turnEnded(page);
  await expect(said(page, 'user')).toHaveText([/Alpha question/, /Alpha follow-up/]);
  await historyRow(page, 'Beta question').click();
  await expect(said(page, 'user')).toHaveText([/Beta question/]);

  expect(await probeOf(page), 'the page reloaded').toBe('same document');
});

test('a live reply and draft stay in the same chat through Files, Tasks, Messages and phone', async ({
  browser, baseURL, request,
}, testInfo) => {
  await setStreamConfig(request, { mode: 'held' });
  const { homeDriveId } = user;
  const home = imagoPath(homeDriveId);
  const file = await factories.createPage(homeDriveId, { type: 'DOCUMENT', title: 'Transition notes' });
  const filePath = imagoPath(homeDriveId, `files/${file.id}`);
  const channel = await factories.createPage(homeDriveId, { type: 'CHANNEL', title: 'Transition channel', isPrivate: false });
  const page = await signedIn(browser, baseURL, home);
  await page.setViewportSize({ width: 1440, height: 820 });
  await ready(page);
  let turns = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/ai/chat') turns++;
  });
  // A separate paragraph starts the same visual line at every width.
  const passage = 'Remember this passage as the workspace changes.';
  await ask(page, [
    ...Array.from({ length: 28 }, (_, index) => `Short line ${index + 1}.`),
    passage,
    ...Array.from({ length: 26 }, (_, index) =>
      `Paragraph ${index + 1}. This longer section wraps differently on phones, tablets and desktop. `.repeat(2)),
  ].join('\n\n'), 'button');
  await expect(said(page, 'assistant')).toContainText('chunk-0');

  const fileName = 'draft-diagram.png';
  await chat(page).locator('input[type="file"]').setInputFiles({
    name: fileName,
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=', 'base64'),
  });
  await composer(page).fill('A draft for after the reply');
  const scroller = chat(page).getByTestId('chat-messages-area').locator('..');
  await expect(chat(page).getByRole('button', { name: `Remove ${fileName}` })).toBeVisible();
  // The thread glides after a send, and `wheel` returns before it scrolls. Both have to be over before
  // the passage is lined up: a wheel that lands later takes it up to 180px further.
  const scrollTop = () => scroller.evaluate(node => node.scrollTop);
  let rested = -1;
  await expect.poll(async () => {
    const before = rested;
    rested = await scrollTop();
    return rested === before;
  }, { message: 'the thread came to rest', intervals: [250] }).toBe(true);
  await scroller.hover({ position: { x: 20, y: 30 } });
  await page.mouse.wheel(0, -180);
  await expect.poll(async () => Math.round(rested - await scrollTop()), 'the whole wheel landed').toBe(180);
  const passageOffset = (align = false) => scroller.evaluate((node, { passage, align }) => {
    const message = node.querySelector('[data-role="user"]');
    if (!message) throw new Error('No user message');
    const text = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
    for (let child = text.nextNode(); child !== null; child = text.nextNode()) {
      const offset = child.textContent?.indexOf(passage) ?? -1;
      if (offset < 0) continue;
      const marker = document.createRange();
      marker.setStart(child, offset);
      marker.setEnd(child, offset + 1);
      const top = () => marker.getBoundingClientRect().top - node.getBoundingClientRect().top;
      if (align) node.scrollTop += top() + 1;
      return top();
    }
    throw new Error('Reading passage is missing');
  }, { passage, align });
  const originalPosition = await passageOffset(true);
  expect(Math.abs(originalPosition)).toBeLessThan(4);
  const readSamePassage = async () => {
    await expect.poll(async () => Math.abs(await passageOffset() - originalPosition)).toBeLessThan(5);
  };

  const originalComposer = await composer(page).elementHandle();
  const originalChat = await chat(page).elementHandle();
  const originalScroller = await scroller.elementHandle();
  const stillLive = async () => {
    await expect(composer(page)).toHaveValue('A draft for after the reply');
    await expect(chat(page).getByRole('button', { name: `Remove ${fileName}` })).toBeVisible();
    await expect(said(page, 'assistant')).toHaveCount(1);
    await expect(said(page, 'assistant')).toContainText('chunk-0');
    await expect(stopButton(page)).toBeVisible();
    expect(await composer(page).evaluate((node, original) => node === original, originalComposer)).toBe(true);
    expect(await chat(page).evaluate((node, original) => node === original, originalChat)).toBe(true);
    expect(await scroller.evaluate((node, original) => node === original, originalScroller)).toBe(true);
  };
  const proof = async (name: string) => {
    await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
  };
  const navigate = async (label: string, path: string) => {
    await railLink(page, label).click();
    await page.waitForURL(addressIs(path));
  };

  const list = page.locator('[data-slot="list"]');
  const object = page.locator('[data-slot="object"]');
  const shell = page.locator('[data-section][data-hydrated]');
  await navigate('Tasks', imagoPath(homeDriveId, 'tasks'));
  await list.getByRole('link', { name: 'Due today' }).first().click();
  await page.waitForURL(addressIs(imagoPath(homeDriveId, 'tasks/view/today')));
  await expect(shell).toHaveAttribute('data-imago', 'docked');
  await stillLive();
  await proof('docked alongside Tasks');
  await object.getByRole('link', { name: 'Close page' }).click();
  await expect(shell).toHaveAttribute('data-imago', 'ground');
  await stillLive();

  await navigate('Messages', imagoPath(homeDriveId, 'messages'));
  await list.getByText('Transition channel', { exact: true }).click();
  await page.waitForURL(addressIs(imagoPath(homeDriveId, `messages/${channel.id}`)));
  await stillLive();
  await readSamePassage();
  await object.getByRole('link', { name: 'Close page' }).click();
  await expect(shell).toHaveAttribute('data-imago', 'ground');
  await stillLive();

  await list.getByRole('button', { name: 'Showing Home' }).click();
  await page.waitForURL(addressIs(imagoAllDrivesPath(homeDriveId, 'messages')));
  await list.getByRole('link', { name: 'New message' }).click();
  await page.waitForURL(addressIs(imagoDmPath('new')));
  await object.getByRole('link', { name: 'Close page' }).click();
  await page.waitForURL(addressIs(imagoDmPath()));
  await stillLive();
  await readSamePassage();

  await navigate('Pages', imagoAllDrivesPath(homeDriveId, 'files'));
  await list.getByRole('button', { name: 'Showing all drives' }).click();
  await page.waitForURL(addressIs(imagoPath(homeDriveId, 'files')));
  await list.getByText('Transition notes', { exact: true }).click();
  await page.waitForURL(addressIs(filePath));
  await stillLive();
  await page.setViewportSize({ width: 1100, height: 820 });
  await expect(shell).toHaveAttribute('data-imago', 'overlay');
  await stillLive();
  await readSamePassage();
  await proof('tablet Imago overlay');
  await chat(page).getByRole('button', { name: 'Collapse Imago' }).click();
  await expect(chat(page)).toHaveCount(0);
  await object.getByRole('button', { name: 'Ask' }).click();
  await stillLive();

  await page.setViewportSize({ width: 800, height: 820 });
  await expect(shell).toHaveAttribute('data-tier', 'narrow');
  await expect(chat(page)).toHaveCount(0);
  await expect(list).toHaveAttribute('data-placement', 'inline');
  await list.getByRole('button', { name: 'Close sidebar' }).click();
  await expect(list).toHaveAttribute('inert', '');
  await object.getByRole('button', { name: 'Ask' }).click();
  await stillLive();
  await readSamePassage();

  await page.setViewportSize({ width: 390, height: 820 });
  await expect(shell).toHaveAttribute('data-tier', 'phone');
  await expect(chat(page)).toHaveCount(0);
  await object.getByRole('button', { name: 'Ask' }).click();
  await stillLive();
  await readSamePassage();
  await proof('phone Imago over the same document');
  await chat(page).getByRole('button', { name: 'Back to Transition notes' }).click();
  await expect(object.getByRole('button', { name: 'Ask' })).toBeFocused();
  await expect(chat(page)).toHaveCount(0);

  await page.setViewportSize({ width: 1440, height: 820 });
  await expect(shell).toHaveAttribute('data-imago', 'docked');
  await stillLive();
  await navigate('Chat', home);
  await stillLive();
  await readSamePassage();
  await proof('full-width reply at the original reading position');
  expect(turns).toBe(1);
  expect(await releaseStreams(request)).toBe(1);
  await expect(said(page, 'assistant')).toContainText('chunk-1');
  await turnEnded(page);
  await expect(composer(page)).toHaveValue('A draft for after the reply');
  await readSamePassage();
});

test('on a phone the chat runs to the bottom edge, and its composer alone clears the home indicator', async ({
  browser, baseURL,
}, testInfo) => {
  // An iPhone's screen, home indicator included (viewport-fit=cover draws under it).
  const screen = { width: 393, height: 852 };
  const indicator = 34;
  const page = await signedIn(browser, baseURL, imagoPath(user.homeDriveId));
  await page.setViewportSize(screen);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: indicator } });
  await expect(shell(page)).toHaveAttribute('data-tier', 'phone');
  await ready(page);

  /**
   * How far above the screen's bottom the composer card sits, and how far above it the nearest
   * clipping ancestor ends. A clip above the edge cuts the card's shadow and the thread in a line.
   */
  const foot = (box: Locator) => box.evaluate((field) => {
    const card = field.closest('.rounded-2xl');
    if (card === null) throw new Error('No composer card');
    const bottoms: number[] = [];
    for (let node = card.parentElement; node !== null; node = node.parentElement) {
      if (getComputedStyle(node).overflowY === 'visible') continue;
      // Overflow clips at the padding box; a padded ancestor clips below its own padding.
      bottoms.push(node.getBoundingClientRect().bottom);
    }
    return {
      gap: Math.round(window.innerHeight - card.getBoundingClientRect().bottom),
      clip: Math.round(window.innerHeight - Math.min(...bottoms)),
    };
  });
  const clear = { gap: indicator, clip: 0 };
  const proof = async (name: string) => {
    await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
  };

  await expect.poll(() => foot(composer(page)), 'a new chat').toEqual(clear);
  await proof('new chat');

  await ask(page, 'What ships in October?');
  await turnEnded(page);
  await expect.poll(() => foot(composer(page)), 'an open thread').toEqual(clear);
  await proof('thread');

  // History takes the chat's place, with no composer to clear the indicator: the pane does.
  await chat(page).getByRole('button', { name: 'Chat history', exact: true }).click();
  await expect(composer(page)).toBeHidden();
  await expect(chat(page)).toHaveCSS('padding-bottom', `${indicator}px`);
  await chat(page).getByRole('button', { name: 'Chat history', exact: true }).click();
  await expect.poll(() => foot(composer(page)), 'the thread again').toEqual(clear);

  // An agent page hosts the same chat inside the page body.
  const agent = await factories.createPage(user.homeDriveId, { type: 'AI_CHAT', title: 'Launch agent' });
  await page.goto(imagoPath(user.homeDriveId, `files/${agent.id}`));
  await hydrated(page);
  const agentComposer = page.getByLabel('Message Launch agent', { exact: true });
  await expect(agentComposer).toBeEditable({ timeout: TURN_MS });
  await expect.poll(() => foot(agentComposer), 'an agent page').toEqual(clear);
  await proof('agent page');

  // Without a home indicator the composer keeps its 12px.
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0 } });
  await expect.poll(() => foot(agentComposer), 'no home indicator').toEqual({ gap: 12, clip: 0 });
});
