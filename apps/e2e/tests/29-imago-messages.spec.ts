import { test, expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { channelMessages } from '@pagespace/db/schema/chat';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { eq } from '@pagespace/db/operators';
import { directMessages, dmConversations } from '@pagespace/db/schema/social';
import { factories } from '@pagespace/db/test/factories';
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
  pathnameIs,
  signIn,
  watchSocket,
  type ImagoUser,
} from '../fixtures/imago.fixture';

/**
 * # Messaging in imago, between two people (IMG-8.6)
 *
 * Two users, each signed in through the real magic-link route in a browser of their own,
 * against real web, realtime and imago servers and a real database. Nothing is mocked: a post
 * typed into one browser travels POST → apps/web → realtime → the other browser's socket →
 * SWR → the screen.
 *
 * ## Requires
 *
 * The same topology as 27-imago-shell.spec.ts (the CI `e2e` job): web's production build
 * behind the e2e proxy, and realtime on the same origin at
 * /socket.io — the shipped CSP is `connect-src 'self'`, so a realtime on another origin
 * connects no socket at all and nothing here could arrive.
 *
 * ## Live, not loaded
 *
 * "It appeared" is not by itself evidence of live delivery: a reload or a navigation would
 * also show it. So each receiving page carries a JS probe on `window` from before the send,
 * and the probe must survive to the end. A document load drops it.
 *
 * ## Ordering, without sleeps
 *
 * realtime delivers a room's broadcast only to sockets already in the room, and it has no
 * acknowledgement for a join. So the sender acts only after the receiver's socket has
 * connected (its own notification room is joined in realtime's connection handler, before
 * any later broadcast) or has asked to join the thread's room — and the sender's own sign-in
 * and page load stand between that and the send.
 */

type Probed = Window & { __probe?: string };

const rail = (page: Page) => page.getByRole('navigation', { name: 'Sections' });
const railLink = (page: Page, name: string) => rail(page).getByRole('link', { name, exact: true });
const listLink = (page: Page, name: string) =>
  page.locator('[data-slot="list"]').getByRole('link', { name, exact: true });
const thread = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const post = (scope: Locator, text: string) => scope.getByRole('article').filter({ hasText: text });

/** A probe only the same document can still carry. */
const tagDocument = (page: Page) =>
  page.evaluate(() => {
    (window as Probed).__probe = 'same document';
  });
const probeOf = (page: Page) => page.evaluate(() => (window as Probed).__probe ?? null);

/** Types into the thread's composer and sends with Enter, then waits for apps/web to store it. */
const send = async (scope: Locator, text: string): Promise<void> => {
  const composer = scope.getByRole('combobox');
  await composer.fill(text);
  await composer.press('Enter');
  await expect(composer).toHaveValue('');
  await expect(post(scope, text)).toHaveCount(1);
  await expect(post(scope, text)).not.toHaveAttribute('aria-busy', 'true');
};

let created: string[] = [];
const contexts: BrowserContext[] = [];

/** Two people who share a team drive with a public channel in it. */
let poster: ImagoUser;
let reader: ImagoUser;
let driveId: string;
let channelId: string;

test.beforeEach(async () => {
  const run = Math.random().toString(36).slice(2, 8);
  poster = await imagoUser(`Ada ${run}`);
  reader = await imagoUser(`Grace ${run}`);
  created = [poster.id, reader.id];
  ({ id: driveId } = await factories.createDrive(poster.id, { name: `Team ${run}` }));
  await factories.createDriveMember(driveId, reader.id, { role: 'MEMBER' });
  ({ id: channelId } = await factories.createPage(driveId, { type: 'CHANNEL', title: 'general', isPrivate: false }));
});

// In teardown, not inline, so a failing assertion never leaks a browser or a row.
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close()));
  await deleteUsers(created);
});

const open = async (browser: Parameters<typeof freshBrowser>[0], baseURL: string | undefined) => {
  const opened = await freshBrowser(browser, baseURL ?? '');
  contexts.push(opened.context);
  return { page: opened.page, socket: watchSocket(opened.page) };
};

test('a channel post from one member reaches the other live, with the unread badge', async ({
  browser,
  baseURL,
}) => {
  const messages = imagoPath(driveId, 'messages');
  const channel = imagoPath(driveId, `messages/${channelId}`);

  // The reader looks at the drive's Messages list, with nothing unread.
  const theirs = await open(browser, baseURL);
  await signIn(theirs.page, reader, messages);
  await hydrated(theirs.page);
  await expect(listLink(theirs.page, 'general')).toBeVisible();
  await expect(railLink(theirs.page, 'Messages')).toBeVisible();
  await theirs.socket.connected();
  await tagDocument(theirs.page);

  // The poster opens the channel and posts in it.
  const mine = await open(browser, baseURL);
  await signIn(mine.page, poster, channel);
  await hydrated(mine.page);
  await send(thread(mine.page, '# general'), 'first light');

  // The reader's list row and rail badge count it, in the same document.
  await expect(listLink(theirs.page, 'general, 1 unread')).toBeVisible();
  await expect(railLink(theirs.page, 'Messages, 1 unread')).toBeVisible();
  expect(await probeOf(theirs.page), 'the reader’s page reloaded').toBe('same document');

  // Opening the channel shows the post, by its author, and reading it clears the badge.
  await listLink(theirs.page, 'general, 1 unread').click();
  await theirs.page.waitForURL(pathnameIs(channel));
  const reading = thread(theirs.page, '# general');
  await expect(post(reading, 'first light')).toContainText(poster.name);
  await expect(railLink(theirs.page, 'Messages')).toBeVisible();

  // With the channel open on both sides, the next post arrives in the reader's thread live.
  await theirs.socket.asked('join_channel', channelId);
  await send(thread(mine.page, '# general'), 'second light');
  await expect(post(reading, 'second light')).toBeVisible();
  await expect(post(reading, 'first light')).toContainText(poster.name);
  expect(await probeOf(theirs.page), 'the reader’s page reloaded').toBe('same document');
});

test('All drives keeps two drives’ channels in view through open, reload, and Back', async ({ browser, baseURL }) => {
  const otherDrive = await factories.createDrive(poster.id, { name: 'Editorial' });
  const otherChannel = await factories.createPage(otherDrive.id, { type: 'CHANNEL', title: 'editing', isPrivate: false });
  const personal = await factories.createPage(poster.homeDriveId, { type: 'CHANNEL', title: 'personal', isPrivate: true });
  const { page } = await open(browser, baseURL);
  await signIn(page, poster, imagoPath(poster.homeDriveId));
  await page.goto(imagoHomePath);
  await hydrated(page);
  await railLink(page, 'Messages').click();

  const sidebar = page.locator('[data-slot="list"]');
  const allDrives = sidebar.getByRole('button', { name: 'Showing all drives', exact: true });
  const generalPath = imagoAllDrivesPath(driveId, `messages/${channelId}`);
  const editingPath = imagoAllDrivesPath(otherDrive.id, `messages/${otherChannel.id}`);

  await expect(allDrives).toBeVisible();
  await listLink(page, 'general').click();
  await page.waitForURL(addressIs(generalPath));
  await expect(thread(page, '# general')).toBeVisible();
  await expect(listLink(page, 'editing')).toBeVisible();

  await listLink(page, 'editing').click();
  await page.waitForURL(addressIs(editingPath));
  await expect(thread(page, '# editing')).toBeVisible();
  await expect(allDrives).toBeVisible();
  await expect(listLink(page, 'general')).toBeVisible();

  await page.reload();
  await hydrated(page);
  await expect(allDrives).toBeVisible();
  await expect(listLink(page, 'general')).toBeVisible();
  await page.goBack();
  await page.waitForURL(addressIs(generalPath));
  await expect(allDrives).toBeVisible();
  await expect(listLink(page, 'editing')).toBeVisible();

  await sidebar.getByRole('button', { name: 'Choose a drive', exact: true }).click();
  await page.getByRole('dialog', { name: 'Switch drive' }).getByRole('option', { name: /Home/ }).first().click();
  const homeScope = sidebar.getByRole('button', { name: 'Showing Home', exact: true });
  await expect(homeScope).toBeVisible();
  await expect(listLink(page, 'personal')).toHaveAttribute('href', imagoPath(poster.homeDriveId, `messages/${personal.id}`));
  await expect(listLink(page, 'editing')).toHaveCount(0);

  await homeScope.click();
  await expect(allDrives).toBeVisible();
  await expect(listLink(page, 'general')).toBeVisible();
  await expect(listLink(page, 'editing')).toBeVisible();
});

test('a DM round-trips a message both ways', async ({ browser, baseURL }) => {
  // The poster starts the conversation through apps/web, as classic's "Message" button does:
  // from inside their signed-in page. Not `page.request`: in production web sets the session
  // cookie Secure, and Playwright's request context withholds Secure cookies over http while
  // Chromium (which trusts 127.0.0.1) sends them — so only the browser's own fetch is the
  // signed-in path on the CI origin.
  const mine = await open(browser, baseURL);
  await signIn(mine.page, poster, imagoDmPath());
  const started = await mine.page.evaluate(async (recipientId) => {
    const { csrfToken } = (await (await fetch('/api/auth/csrf')).json()) as { csrfToken: string };
    const response = await fetch('/api/messages/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ recipientId }),
    });
    return { status: response.status, body: await response.text() };
  }, reader.id);
  expect(started.status, started.body).toBe(200);
  const { conversation } = JSON.parse(started.body) as { conversation: { id: string } };
  const dm = imagoDmPath(conversation.id);

  // The reader opens it, empty, named for the poster.
  const theirs = await open(browser, baseURL);
  await signIn(theirs.page, reader, dm);
  await hydrated(theirs.page);
  const readerThread = thread(theirs.page, poster.name);
  await expect(readerThread.getByRole('combobox')).toBeEditable();
  await expect(readerThread.getByRole('article')).toHaveCount(0);
  await theirs.socket.asked('join_dm_conversation', conversation.id);
  await tagDocument(theirs.page);

  // The poster opens it and writes; the reader sees it arrive.
  await mine.page.goto(dm);
  await hydrated(mine.page);
  const posterThread = thread(mine.page, reader.name);
  await expect(posterThread.getByRole('combobox')).toBeEditable();
  await expect(posterThread.getByRole('article')).toHaveCount(0);
  await mine.socket.asked('join_dm_conversation', conversation.id);
  await tagDocument(mine.page);
  await send(posterThread, 'are you there?');
  await expect(post(readerThread, 'are you there?')).toContainText(poster.name);

  // The reader answers; the poster sees it arrive.
  await send(readerThread, 'right here');
  await expect(post(posterThread, 'right here')).toContainText(reader.name);

  expect(await probeOf(theirs.page), 'the reader’s page reloaded').toBe('same document');
  expect(await probeOf(mine.page), 'the poster’s page reloaded').toBe('same document');
});

/** `count` rows, one a second, the last a minute ago. `Line 1.` is the oldest. */
const lines = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: createId(),
    content: `Line ${index + 1}.`,
    createdAt: new Date(Date.now() - 60_000 - (count - 1 - index) * 1000),
  }));

/** Presses `button` with `watched` on screen, and proves the reader still sees it at the same height. */
const loadsAbove = async (scope: Locator, button: string, watched: string, arrives: string) => {
  const load = scope.getByRole('button', { name: button });
  // A list that just opened may still be settling at its end, and pull back once: `trial` waits until it is still.
  await load.scrollIntoViewIfNeeded();
  await load.click({ trial: true });
  const line = scope.getByText(watched, { exact: true });
  await expect(line).toBeInViewport();
  const before = (await line.boundingBox())!.y;
  await load.click();
  await expect(scope.getByText(arrives, { exact: true })).toHaveCount(1);
  await expect(line).toBeInViewport();
  // The row can gain or lose its author line when the row above it arrives: less than a line and a half.
  expect(Math.abs((await line.boundingBox())!.y - before)).toBeLessThan(40);
};

test('a DM and its thread are read back to their first message, in place', async ({ browser, baseURL }) => {
  const id = createId();
  const [participant1Id, participant2Id] = [poster.id, reader.id].sort();
  await db.insert(dmConversations).values({ id, participant1Id, participant2Id, lastMessageAt: new Date() });
  const messages = lines(120);
  await db.insert(directMessages).values(messages.map((line) => ({ ...line, conversationId: id, senderId: poster.id })));
  const parent = messages[119];
  await db.insert(directMessages).values(
    lines(70).map((line) => ({ ...line, content: `Reply ${line.content}`, conversationId: id, senderId: poster.id, parentId: parent.id })),
  );
  await db.update(directMessages).set({ replyCount: 70, lastReplyAt: new Date() }).where(eq(directMessages.id, parent.id));

  const { page } = await open(browser, baseURL);
  await signIn(page, reader, imagoDmPath(id));
  await hydrated(page);
  const dm = thread(page, poster.name);
  await expect(dm.getByText('Line 120.', { exact: true })).toBeInViewport();
  await expect(dm.getByText('Line 70.', { exact: true })).toHaveCount(0);
  await loadsAbove(dm, 'Load older messages', 'Line 71.', 'Line 21.');
  await loadsAbove(dm, 'Load older messages', 'Line 21.', 'Line 1.');
  await expect(dm.getByRole('button', { name: 'Load older messages' })).toHaveCount(0);

  await dm.getByRole('button', { name: /70 replies/ }).click();
  const replies = page.getByRole('complementary', { name: 'Thread' });
  await expect(replies.getByText('Reply Line 70.', { exact: true })).toBeInViewport();
  await loadsAbove(replies, 'Load older replies', 'Reply Line 21.', 'Reply Line 1.');
  await expect(replies.getByRole('button', { name: 'Load older replies' })).toHaveCount(0);
});

test('an undone deletion puts the message back in an open channel, in its place', async ({ browser, baseURL }) => {
  const messages = lines(3);
  await db.insert(channelMessages).values(
    messages.map((line, index) => ({ ...line, pageId: channelId, userId: poster.id, isActive: index !== 1 })),
  );
  const activityId = createId();
  await db.insert(activityLogs).values({
    id: activityId, userId: poster.id, actorEmail: 'ada@example.com', operation: 'message_delete', resourceType: 'message',
    resourceId: messages[1].id, driveId, pageId: channelId, metadata: { conversationType: 'channel' }, timestamp: new Date(),
  });
  const channel = imagoPath(driveId, `messages/${channelId}`);

  const theirs = await open(browser, baseURL);
  await signIn(theirs.page, reader, channel);
  await hydrated(theirs.page);
  const shown = thread(theirs.page, '# general').getByText(/^Line \d\.$/);
  await expect(shown).toHaveText(['Line 1.', 'Line 3.']);
  await theirs.socket.asked('join_channel', channelId);
  await tagDocument(theirs.page);

  const mine = await open(browser, baseURL);
  await signIn(mine.page, poster, channel);
  const status = await mine.page.evaluate(async (id) => {
    const { csrfToken } = (await (await fetch('/api/auth/csrf')).json()) as { csrfToken: string };
    const response = await fetch(`/api/activities/${id}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ context: 'drive' }),
    });
    return response.status;
  }, activityId);
  expect(status).toBe(200);

  await expect(shown).toHaveText(['Line 1.', 'Line 2.', 'Line 3.']);
  expect(await probeOf(theirs.page), 'the reader’s page reloaded').toBe('same document');
});
