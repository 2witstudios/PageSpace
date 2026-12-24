import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { db } from '@pagespace/db/db';
import { taskItems } from '@pagespace/db/schema/tasks';
import { pages } from '@pagespace/db/schema/core';
import { eq } from '@pagespace/db/operators';
import { driveMembers } from '@pagespace/db/schema/members';
import { conversations } from '@pagespace/db/schema/conversations';
import { factories } from '@pagespace/db/test/factories';
import { DEFAULT_AI_MODEL, DEFAULT_AI_PROVIDER } from '@pagespace/lib/ai/model-defaults';
import { authedContext, gotoChatPage, sendChatMessage } from '../fixtures/chat.fixture';
import { deleteUsers, freshBrowser, hydrated, imagoPath, imagoUser, pathnameIs, signIn } from '../fixtures/imago.fixture';
import { browserGet } from '../fixtures/browser-api.fixture';
import { createAgentPage, createGlobalConversation, seedChatConversation, seedUser } from '../support/db';
import { mockStreams, releaseStreams, resetMock, setStreamConfig } from '../support/http';

const mock = process.env.E2E_MOCK_OPENROUTER_URL ?? 'http://127.0.0.1:4998';
const TURN = 30_000;
test.setTimeout(150_000);

async function scriptTool(request: APIRequestContext, name: string, args: Record<string, unknown>, prompt: string) {
  expect((await request.post(`${mock}/__next-tool`, { data: { name, arguments: args, prompt } })).ok()).toBe(true);
}

const nextTool = (request: APIRequestContext, name: string, pageId: string, prompt: string) => scriptTool(request, name, { pageId }, prompt);

async function destination(userId: string) {
  const drive = await factories.createDrive(userId, { name: 'Presentation destination' });
  const page = await factories.createPage(drive.id, {
    title: 'Presentation notes', type: 'DOCUMENT', content: '<p>A visible page excerpt.</p>',
  });
  return { driveId: drive.id, pageId: page.id };
}

test('an agent page shows an authorized cross-drive preview in both windows and opens the tab in the sender’s once', async ({ browser, baseURL, request }) => {
  await resetMock(request);
  const user = await seedUser();
  const target = await destination(user.userId);
  const agentId = await createAgentPage(user.driveId, user.userId);
  await db.update(pages).set({ userScopedAccess: true }).where(eq(pages.id, agentId));
  const conversationId = await seedChatConversation(agentId, user.userId);
  const viewport = { width: 1450, height: 900 };
  const sender = await authedContext(browser, user.sessionToken, baseURL!, { viewport });
  const observer = await authedContext(browser, user.sessionToken, baseURL!, { viewport });
  try {
    const page = await sender.newPage();
    const other = await observer.newPage();
    const chat = await gotoChatPage(page, user.driveId, agentId, conversationId);
    const otherChat = await gotoChatPage(other, user.driveId, agentId, conversationId);
    const excerpt = (scope: Locator) => scope.getByText('A visible page excerpt.');
    const opened = (tab: Page) => tab.getByRole('tab', { name: 'Presentation notes' });

    await nextTool(request, 'show_page', target.pageId, 'Show the notes');
    await sendChatMessage(chat, 'Show the notes');
    await expect(excerpt(chat)).toBeVisible({ timeout: TURN });
    await expect(excerpt(otherChat)).toBeVisible({ timeout: TURN });
    await expect(chat.getByTestId('chat-stop')).toBeHidden({ timeout: TURN });

    await nextTool(request, 'open_page_in_tab', target.pageId, 'Open the notes in an app tab');
    await sendChatMessage(chat, 'Open the notes in an app tab');
    await expect(opened(page)).toHaveCount(1, { timeout: TURN });
    await expect(chat.getByTestId('chat-stop')).toBeHidden({ timeout: TURN });
    await expect(otherChat.getByText('Open the notes in an app tab')).toBeVisible({ timeout: TURN });
    await expect(opened(other)).toHaveCount(0);

    // Opening the conversation again shows the same preview and opens no second tab.
    await gotoChatPage(page, user.driveId, agentId, conversationId);
    await expect(excerpt(chat)).toBeVisible({ timeout: TURN });
    await expect(opened(page)).toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('link', { name: 'Open Presentation notes', exact: true }).click();
    await page.waitForURL(pathnameIs(imagoPath(target.driveId, `files/${target.pageId}`)));
  } finally {
    await Promise.all([sender.close(), observer.close()]);
    await resetMock(request);
    await deleteUsers([user.userId]);
  }
});

test('Imago keeps an All drives tab across phone, reload and browser history', async ({ browser, baseURL, request }) => {
  await resetMock(request);
  const user = await imagoUser('Imago presentation', { currentAiProvider: DEFAULT_AI_PROVIDER, currentAiModel: DEFAULT_AI_MODEL });
  const target = await destination(user.id);
  const targetPath = `${imagoPath(target.driveId, `files/${target.pageId}`)}?scope=all`;
  const { context, page } = await freshBrowser(browser, baseURL ?? '');
  try {
    await page.setViewportSize({ width: 1450, height: 900 });
    await signIn(page, user, imagoPath(user.homeDriveId));
    const source = `${imagoPath(user.homeDriveId)}?scope=all`;
    await page.goto(source);
    await hydrated(page);
    const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
    const input = chat.getByLabel('Message Imago', { exact: true });
    await nextTool(request, 'show_page', target.pageId, 'Show the notes');
    await sendTurn(page, chat, input, 'Show the notes');
    await expect(page.getByText('A visible page excerpt.')).toBeVisible({ timeout: TURN });
    await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0, { timeout: TURN });

    await setStreamConfig(request, { mode: 'held' });
    await nextTool(request, 'open_page_in_tab', target.pageId, 'Open the notes in an app tab');
    await sendTurn(page, chat, input, 'Open the notes in an app tab');
    await expect.poll(() => mockStreams(request).then((stream) => stream.held), { timeout: TURN }).toBe(1);
    await page.setViewportSize({ width: 390, height: 845 });
    const phoneLink = page.getByRole('link', { name: 'Open Presentation notes', exact: true });
    await expect(phoneLink).toBeVisible({ timeout: TURN });
    await expect(phoneLink).toHaveAttribute('href', targetPath);
    await page.setViewportSize({ width: 1450, height: 900 });
    await releaseStreams(request);
    const tab = page.getByRole('tab', { name: 'Presentation notes' });
    await expect(tab).toHaveCount(1, { timeout: TURN });
    await page.reload();
    await hydrated(page);
    await expect(tab).toHaveCount(1, { timeout: TURN });
    // The tab is the link itself (IMX-6.6: a tab holds nothing interactive).
    const tabLink = tab;
    await expect(tabLink).toHaveAttribute('href', targetPath);
    await tabLink.click();
    await expect(page).toHaveURL((url) => url.pathname + url.search === targetPath);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await page.reload();
    await hydrated(page);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await page.goBack();
    await expect(page).toHaveURL((url) => url.pathname + url.search === source);
    await expect(tab).toHaveCount(1);
    await page.goForward();
    await expect(page).toHaveURL((url) => url.pathname + url.search === targetPath);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  } finally {
    await context.close();
    await resetMock(request);
    await deleteUsers([user.id]);
  }
});

test('a shared transcript and the preview API reflect a second viewer’s grant and revocation', async ({ browser, baseURL, request }) => {
  await resetMock(request);
  const owner = await seedUser();
  const viewer = await seedUser();
  const target = await destination(owner.userId);
  const agentId = await createAgentPage(owner.driveId, owner.userId);
  await db.update(pages).set({ userScopedAccess: true }).where(eq(pages.id, agentId));
  const conversationId = await seedChatConversation(agentId, owner.userId);
  await db.update(conversations).set({ isShared: true }).where(eq(conversations.id, conversationId));
  await factories.createDriveMember(owner.driveId, viewer.userId, { role: 'MEMBER' });
  const context = await authedContext(browser, viewer.sessionToken, baseURL!);
  const sender = await authedContext(browser, owner.sessionToken, baseURL!);
  try {
    const origin = await sender.newPage();
    const sent = await gotoChatPage(origin, owner.driveId, agentId, conversationId);
    const prompt = 'Show the notes in our shared transcript';
    await nextTool(request, 'show_page', target.pageId, prompt);
    await sendChatMessage(sent, prompt);
    await expect(sent.getByText('A visible page excerpt.')).toBeVisible({ timeout: TURN });
    await expect(sent.getByTestId('chat-stop')).toHaveCount(0, { timeout: TURN });

    const page = await context.newPage();
    const reopen = () => gotoChatPage(page, owner.driveId, agentId, conversationId);
    const transcript = await reopen();
    const excerpt = transcript.getByText('A visible page excerpt.');
    const unavailable = transcript.getByText('Page preview unavailable.', { exact: true });
    const preview = () => page.evaluate(async (pageId) => {
      const response = await fetch(`/api/pages/${pageId}/preview`);
      return { status: response.status, body: await response.text() };
    }, target.pageId);

    await expect(transcript.getByText(prompt, { exact: true })).toBeVisible();
    await expect(unavailable).toBeVisible({ timeout: TURN });
    expect(await preview()).toEqual({ status: 404, body: JSON.stringify({ error: 'Page unavailable' }) });
    const grant = await factories.createDriveMember(target.driveId, viewer.userId, { role: 'MEMBER' });
    await expect.poll(preview, { timeout: TURN }).toEqual({ status: 200, body: expect.stringContaining('A visible page excerpt.') });
    await reopen();
    await expect(excerpt).toBeVisible({ timeout: TURN });
    await db.delete(driveMembers).where(eq(driveMembers.id, grant.id));
    await expect.poll(preview, { timeout: TURN }).toEqual({ status: 404, body: JSON.stringify({ error: 'Page unavailable' }) });
    await reopen();
    await expect(unavailable).toBeVisible({ timeout: TURN });
    await expect(excerpt).toHaveCount(0);
  } finally {
    await Promise.all([context.close(), sender.close()]);
    await resetMock(request);
    await deleteUsers([owner.userId, viewer.userId]);
  }
});

async function sendTurn(page: Page, surface: Locator, composer: Locator, text: string) {
  const button = surface.getByRole('button', { name: 'Send message', exact: true });
  await expect(async () => {
    await composer.fill(text);
    await expect(composer).toHaveValue(text, { timeout: 1_000 });
    await expect(button).toBeEnabled({ timeout: 1_000 });
  }).toPass({ timeout: TURN });
  const sent = page.waitForResponse((response) =>
    response.request().method() === 'POST' && /^\/api\/ai\/(?:chat|global\/[^/]+\/messages)$/.test(new URL(response.url()).pathname),
    { timeout: TURN },
  );
  await button.click();
  const response = await sent;
  expect(response.ok()).toBe(true);
  const admission = await response.json() as { mode: string; messageId: string };
  expect(admission).toMatchObject({ mode: 'detached', messageId: expect.any(String) });
  return { body: response.request().postDataJSON() as unknown, messageId: admission.messageId };
}

async function bindConversation(page: Page, driveId: string, conversationId: string, options: { envId?: null } = {}) {
  const result = await page.evaluate(async ({ driveId, conversationId, options }) => {
    const { csrfToken } = await (await fetch('/api/auth/csrf')).json();
    const response = await fetch('/api/agent-workspaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ firstThing: 'claim', name: 'Presentation grid', driveId, conversationId, ...options }),
    });
    return { status: response.status, body: await response.text() };
  }, { driveId, conversationId, options });
  expect(result.status, result.body).toBe(201);
  return (JSON.parse(result.body) as { session: { workspaceId: string } }).session.workspaceId;
}

type TestNode = { id: string; target?: { kind: string; id: string } };

const nodesFor = async (page: Page, workspaceId: string): Promise<TestNode[]> =>
  (JSON.parse((await browserGet(page, `/api/agent-workspaces/${workspaceId}/nodes`)).body) as { nodes: TestNode[] }).nodes;

async function expectPlacedDocument(page: Page, grid: Locator, workspaceId: string, pageId: string) {
  await expect.poll(async () => (await nodesFor(page, workspaceId)).filter(node => node.target?.kind === 'page' && node.target.id === pageId).length, { timeout: TURN }).toBe(1);
  const documentText = page.locator('[contenteditable="true"]').getByText('A visible page excerpt.', { exact: true });
  const documentPane = grid.getByTestId('pane-bar').locator('..').filter({ has: documentText });
  const paneBar = documentPane.getByTestId('pane-bar');
  await expect(paneBar).toHaveAttribute('data-active', 'true', { timeout: TURN });
  await expect(paneBar.getByText('Presentation notes', { exact: true })).toBeVisible();
  await expect(documentPane.locator('[contenteditable="true"]').getByText('A visible page excerpt.', { exact: true })).toBeVisible();
}

test('Imago Console places a page from the retained global assistant chat pane', async ({ browser, baseURL, request }) => {
  await resetMock(request);
  const user = await imagoUser('Assistant grid presentation', { currentAiProvider: DEFAULT_AI_PROVIDER, currentAiModel: DEFAULT_AI_MODEL });
  const target = await destination(user.id);
  const { context, page } = await freshBrowser(browser, baseURL!);
  try {
    await page.setViewportSize({ width: 1450, height: 900 });
    await signIn(page, user, imagoPath(user.homeDriveId));
    const conversationId = await createGlobalConversation(user.id);
    const workspaceId = await bindConversation(page, user.homeDriveId, conversationId, { envId: null });
    const source = (await nodesFor(page, workspaceId)).find((node) => node.target?.kind === 'chat' && node.target.id === conversationId);
    expect(source).toBeDefined();
    await page.goto(`${imagoPath(user.homeDriveId, 'agents')}?workspace=${workspaceId}&c=${conversationId}`);
    await hydrated(page);
    const grid = page.getByTestId('session-panes');
    await scriptTool(request, 'execute_tool', { tool_name: 'open_page_pane', parameters: { pageId: target.pageId } }, 'Open these notes from the assistant pane');
    expect((await sendTurn(page, grid, grid.getByTestId('chat-textarea'), 'Open these notes from the assistant pane')).body).toMatchObject({
      conversationId, presentation: { grid: { workspaceId, nodeId: source?.id } },
    });
    await expectPlacedDocument(page, grid, workspaceId, target.pageId);
  } finally {
    await context.close();
    await resetMock(request);
    await deleteUsers([user.id]);
  }
});

async function discoveredTools(page: Page, agentId: string, conversationId: string, messageId: string) {
  const path = `/api/ai/page-agents/${agentId}/conversations/${conversationId}/messages?limit=20`;
  const { messages } = JSON.parse((await browserGet(page, path)).body) as {
    messages: { id: string; role: string; parts: { type: string; toolName?: string; output?: { tools?: { name: string }[] } }[] }[];
  };
  const reply = messages.find((message) => message.id === messageId && message.role === 'assistant');
  const result = reply?.parts.find((part) => part.type === 'tool-tool_search' || part.toolName === 'tool_search');
  return result?.output?.tools?.map(({ name }) => name) ?? null;
}

test('Imago discovers pane tools only from the grid and places a page from the same bound conversation', async ({ browser, baseURL, request }) => {
  await resetMock(request);
  const user = await imagoUser('Grid presentation', { currentAiProvider: DEFAULT_AI_PROVIDER, currentAiModel: DEFAULT_AI_MODEL });
  const { id: userId, homeDriveId: driveId } = user;
  const { context, page } = await freshBrowser(browser, baseURL!);
  try {
    await page.setViewportSize({ width: 1450, height: 900 });
    await signIn(page, user, imagoPath(driveId));
    const roster = JSON.parse((await browserGet(page, '/api/user/builtin-agents')).body) as { agents: { key: string; pageId: string }[] };
    const agentId = roster.agents.find(({ key }) => key === 'imago')!.pageId;

    const target = await destination(userId);
    const list = await factories.createPage(target.driveId, { type: 'TASK_LIST', title: 'Launch checklist' });
    const taskPage = await factories.createPage(target.driveId, { type: 'TASK_LIST', title: 'Confirm release', parentId: list.id });
    await db.insert(taskItems).values({ userId, pageId: taskPage.id, priority: 'high', status: 'in_progress' });
    const conversationId = await seedChatConversation(agentId, userId, { contents: ['Previous question', 'Previous answer'] });
    await page.goto(imagoPath(driveId));
    await hydrated(page);
    const workspaceId = await bindConversation(page, driveId, conversationId);
    const source = (await nodesFor(page, workspaceId)).find((node) => node.target?.kind === 'chat' && node.target.id === conversationId);
    expect(source).toBeDefined();
    const ordinary = page.getByRole('complementary', { name: 'Imago', exact: true });
    const ordinaryInput = ordinary.getByLabel('Message Imago', { exact: true });

    await nextTool(request, 'show_page', taskPage.id, 'Show a task');
    expect((await sendTurn(page, ordinary, ordinaryInput, 'Show a task')).body).toMatchObject({ conversationId, presentation: {} });
    await expect(ordinary.getByRole('link', { name: 'Confirm release' })).toBeVisible({ timeout: TURN });
    await expect(ordinary.getByText(/in_progress · high priority/)).toBeVisible();
    await expect(ordinary.getByTestId('chat-stop')).toHaveCount(0, { timeout: TURN });

    const query = { query: 'select:open_page_pane,list_panes,resize_pane,move_pane,arrange_panes,close_pane' };
    await scriptTool(request, 'tool_search', query, 'Find pane tools here');
    const ordinaryTurn = await sendTurn(page, ordinary, ordinaryInput, 'Find pane tools here');
    expect(ordinaryTurn.body).toMatchObject({ conversationId, presentation: {} });
    await expect.poll(() => discoveredTools(page, agentId, conversationId, ordinaryTurn.messageId), { timeout: TURN }).toEqual([]);
    const provider = await request.get(`${mock}/__calls`);
    const recorded = (await provider.json()) as { requests: { tools: string[] }[] };
    expect(recorded.requests.some(({ tools }) => tools.includes('tool_search') && tools.includes('show_page'))).toBe(true);
    expect(recorded.requests.flatMap(({ tools }) => tools)).not.toContain('open_page_pane');
    expect((await nodesFor(page, workspaceId)).filter((node) => node.target?.kind === 'page')).toHaveLength(0);

    const consolePath = imagoPath(driveId, 'agents');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(consolePath);
    await hydrated(page);
    await expect(page.getByRole('region', { name: 'Console: sessions' })).toBeVisible();
    await expect(page.getByTestId('session-panes')).toHaveCount(0);
    await page.setViewportSize({ width: 1450, height: 900 });
    await page.goto(`${consolePath}?workspace=${workspaceId}&c=${conversationId}`);
    await hydrated(page);
    const grid = page.getByTestId('session-panes');
    const input = grid.getByTestId('chat-textarea');
    await expect(grid).toBeVisible({ timeout: TURN });

    await scriptTool(request, 'tool_search', query, 'Find pane tools in the grid');
    const gridTurn = await sendTurn(page, grid, input, 'Find pane tools in the grid');
    expect(gridTurn.body).toMatchObject({
      conversationId, presentation: { grid: { workspaceId, nodeId: source?.id } },
    });
    await expect.poll(() => discoveredTools(page, agentId, conversationId, gridTurn.messageId), { timeout: TURN }).toEqual(
      expect.arrayContaining(['open_page_pane', 'list_panes', 'resize_pane', 'move_pane', 'arrange_panes', 'close_pane']),
    );
    await expect(grid.getByTestId('chat-stop')).toHaveCount(0, { timeout: TURN });

    await scriptTool(request, 'execute_tool', { tool_name: 'open_page_pane', parameters: { pageId: target.pageId } }, 'Put the notes in this grid');
    await sendTurn(page, grid, input, 'Put the notes in this grid');
    await expectPlacedDocument(page, grid, workspaceId, target.pageId);
  } finally {
    await context.close();
    await resetMock(request);
    await deleteUsers([userId]);
  }
});
