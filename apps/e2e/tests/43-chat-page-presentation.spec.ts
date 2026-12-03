import { test, expect, type APIRequestContext } from '@playwright/test';
import { db } from '@pagespace/db/db';
import { pages } from '@pagespace/db/schema/core';
import { eq } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { DEFAULT_AI_MODEL, DEFAULT_AI_PROVIDER } from '@pagespace/lib/ai/model-defaults';
import { authedContext, gotoChatPage, sendChatMessage } from '../fixtures/chat.fixture';
import { deleteUsers, freshBrowser, hydrated, imagoPath, imagoUser, signIn } from '../fixtures/imago.fixture';
import { createAgentPage, seedChatConversation, seedUser } from '../support/db';
import { mockStreams, releaseStreams, resetMock, setStreamConfig } from '../support/http';

const mock = process.env.E2E_MOCK_OPENROUTER_URL ?? 'http://127.0.0.1:4998';
const TURN = 30_000;
test.setTimeout(150_000);

async function nextTool(request: APIRequestContext, name: string, pageId: string) {
  expect((await request.post(`${mock}/__next-tool`, { data: { name, arguments: { pageId } } })).ok()).toBe(true);
}

async function destination(userId: string) {
  const drive = await factories.createDrive(userId, { name: 'Presentation destination' });
  const page = await factories.createPage(drive.id, {
    title: 'Presentation notes', type: 'DOCUMENT', content: '<p>A visible page excerpt.</p>',
  });
  return { driveId: drive.id, pageId: page.id };
}

test('Classic chat shows an authorized cross-drive preview to both viewers and opens the tab for the sender once', async ({ browser, baseURL, request }) => {
  await resetMock(request);
  const user = await seedUser();
  const target = await destination(user.userId);
  const agentId = await createAgentPage(user.driveId, user.userId);
  await db.update(pages).set({ userScopedAccess: true }).where(eq(pages.id, agentId));
  await seedChatConversation(agentId, user.userId);
  const sender = await authedContext(browser, user.sessionToken, baseURL!);
  const observer = await authedContext(browser, user.sessionToken, baseURL!);
  try {
    const page = await sender.newPage();
    const other = await observer.newPage();
    await gotoChatPage(page, user.driveId, agentId);
    await gotoChatPage(other, user.driveId, agentId);
    const messages = page.getByTestId('session-chat');
    const excerpt = (tab: typeof page) => tab.getByTestId('session-chat').getByText('A visible page excerpt.');
    const dest = `/dashboard/${target.driveId}/${target.pageId}`;
    const openCount = (tab: typeof page) => tab.evaluate((path) => {
      const state = JSON.parse(localStorage.getItem('tabs-storage') ?? '{}');
      return (state.state?.tabs ?? []).filter((entry: { path: string }) => entry.path === path).length;
    }, dest);

    await nextTool(request, 'show_page', target.pageId);
    await sendChatMessage(messages, 'Show the notes');
    await expect(excerpt(page)).toBeVisible({ timeout: TURN });
    await expect(excerpt(other)).toBeVisible({ timeout: TURN });
    await expect(messages.getByTestId('chat-stop')).toBeHidden({ timeout: TURN });

    await nextTool(request, 'open_page_in_tab', target.pageId);
    await sendChatMessage(messages, 'Open the notes in an app tab');
    await expect.poll(() => openCount(page), { timeout: TURN }).toBe(1);
    await expect(messages.getByTestId('chat-stop')).toBeHidden({ timeout: TURN });
    await expect(other.getByText('Open the notes in an app tab')).toBeVisible({ timeout: TURN });
    expect(await openCount(other)).toBe(0);

    await page.reload();
    await expect(excerpt(page)).toBeVisible({ timeout: TURN });
    expect(await openCount(page)).toBe(1);
    await expect(page).toHaveURL(new RegExp(`/dashboard/${user.driveId}/${agentId}`));
  } finally {
    await Promise.all([sender.close(), observer.close()]);
    await resetMock(request);
    await deleteUsers([user.userId]);
  }
});

test('Imago keeps the preview and delivers one native tab while a reply crosses the phone breakpoint', async ({ browser, baseURL, request }) => {
  await resetMock(request);
  const user = await imagoUser('Imago presentation', { currentAiProvider: DEFAULT_AI_PROVIDER, currentAiModel: DEFAULT_AI_MODEL });
  const target = await destination(user.id);
  const { context, page } = await freshBrowser(browser, baseURL ?? '');
  try {
    await page.setViewportSize({ width: 1450, height: 900 });
    await signIn(page, user, imagoPath(user.homeDriveId));
    await hydrated(page);
    const input = page.getByLabel('Message Imago', { exact: true });
    const send = async (prompt: string) => {
      await input.fill(prompt);
      await input.press('Enter');
    };
    await nextTool(request, 'show_page', target.pageId);
    await send('Show the notes');
    await expect(page.getByText('A visible page excerpt.')).toBeVisible({ timeout: TURN });
    await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0, { timeout: TURN });

    await setStreamConfig(request, { mode: 'held' });
    await nextTool(request, 'open_page_in_tab', target.pageId);
    await send('Open the notes in an app tab');
    await expect.poll(() => mockStreams(request).then((stream) => stream.held), { timeout: TURN }).toBe(1);
    await page.setViewportSize({ width: 390, height: 845 });
    await page.setViewportSize({ width: 1450, height: 900 });
    await releaseStreams(request);
    const tab = page.getByRole('tab', { name: 'Presentation notes' });
    await expect(tab).toHaveCount(1, { timeout: TURN });
    await page.reload();
    await hydrated(page);
    await expect(tab).toHaveCount(1, { timeout: TURN });
    await tab.click();
    await expect(page).toHaveURL(new RegExp(`/imago/${target.driveId}/files/${target.pageId}`));
  } finally {
    await context.close();
    await resetMock(request);
    await deleteUsers([user.id]);
  }
});
