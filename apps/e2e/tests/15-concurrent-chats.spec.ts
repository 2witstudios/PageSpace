import { test, expect, type BrowserContext } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { seedUser } from '../support/db';
import { setStreamConfig, mockStreams, releaseStreams, resetMock } from '../support/http';
import { authedContext, repliesIn } from '../fixtures/chat.fixture';
import { DESKTOP_VIEWPORT, expectSameDocument, markDocument, openDriveAgent, sendToDriveAgent } from '../fixtures/org.fixture';

/**
 * "A user cannot send a message, open another chat, send a second one, and trust the first
 * completes" was a bug: one AI SDK `Chat` served every conversation on a surface, so a second send
 * stopped the first. Spec 31 covers streaming and Stop in one chat; this one covers two at once.
 *
 * The mock's `held` mode keeps both generations open until released, so "two at once" is read off
 * the mock's own count, never off timing.
 */

// Seed our own openrouter-provider user: the shared storageState user would never reach the mock.
test.use({ storageState: { cookies: [], origins: [] } });
test.setTimeout(150_000);

const openContexts: BrowserContext[] = [];
test.beforeEach(({ request }) => resetMock(request));
test.afterEach(async ({ request }) => {
  await Promise.all(openContexts.splice(0).map((context) => context.close()));
  await resetMock(request);
});

test('a second send while the first is still generating: both stream, and both replies arrive', async ({ browser, baseURL, request }) => {
  await setStreamConfig(request, { mode: 'held' });
  const user = await seedUser();
  for (const title of ['First agent', 'Second agent']) await factories.createPage(user.driveId, { type: 'AI_CHAT', title });
  const context = await authedContext(browser, user.sessionToken, baseURL!, { viewport: DESKTOP_VIEWPORT });
  openContexts.push(context);
  const page = await context.newPage();
  const held = () => mockStreams(request).then((streams) => streams.held);

  const column = await openDriveAgent(page, user.driveId, 'First agent');
  await markDocument(page);
  const choose = async (from: string, to: string) => {
    await column.getByLabel(`Choose agent: ${from}`, { exact: true }).click();
    await column.getByRole('radiogroup', { name: 'Agent', exact: true }).getByRole('radio', { name: new RegExp(`^${to}`) }).click();
    await expect(column.getByLabel(`Message ${to}`, { exact: true })).toBeVisible();
  };

  await sendToDriveAgent(column, 'First agent', 'first question');
  await expect.poll(held, { timeout: 30_000 }).toBe(1);

  // Straight to the other agent and send again: the composer accepts it, and the first is not
  // stopped to make room for it.
  await choose('First agent', 'Second agent');
  await sendToDriveAgent(column, 'Second agent', 'second question');
  await expect.poll(held, { timeout: 30_000 }).toBe(2);

  // Back on the first chat, its reply is still being written.
  await choose('Second agent', 'First agent');
  await expect(column.getByText('first question')).toBeVisible();
  await expect(column.getByTestId('chat-stop')).toBeVisible();
  await expectSameDocument(page);

  // The page itself goes too: neither reply is stopped, and the new page picks the first one up.
  await openDriveAgent(page, user.driveId, 'First agent');
  await expect(column.getByText('first question')).toBeVisible();
  await expect(column.getByTestId('chat-stop')).toBeVisible();
  expect(await held()).toBe(2);
  await markDocument(page);

  await releaseStreams(request);
  await expect.poll(() => mockStreams(request).then((streams) => streams.open), { timeout: 30_000 }).toBe(0);
  await expect(column.getByTestId('chat-stop')).toHaveCount(0, { timeout: 30_000 });
  await expect(repliesIn(column)).toContainText('chunk-1');
  await choose('First agent', 'Second agent');
  await expect(column.getByText('second question')).toBeVisible();
  await expect(repliesIn(column)).toContainText('chunk-1');
  await expectSameDocument(page);
});
