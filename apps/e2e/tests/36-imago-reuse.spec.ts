import { createMcpToken } from '../support/db';
import { mcpPost } from '../support/http';
import { browserGet } from '../fixtures/browser-api.fixture';
import { DEFAULT_AI_PROVIDER, DEFAULT_AI_MODEL } from '@pagespace/lib/ai/model-defaults';
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { db } from '@pagespace/db/db';
import { eq, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { sessions } from '@pagespace/db/schema/sessions';
import { conversations } from '@pagespace/db/schema/conversations';
import { and } from '@pagespace/db/operators';
import { addressIs, imagoUser, freshBrowser, signIn, hydrated, deleteUsers, imagoAllDrivesPath, imagoPath, watchSocket, imagoAccountPath, imagoDmPath, pathnameIs, type ImagoUser } from '../fixtures/imago.fixture';

let user: ImagoUser;
const extraUsers: string[] = [];
const contexts: BrowserContext[] = [];
const mockOrigin = process.env.E2E_MOCK_OPENROUTER_URL ?? `http://127.0.0.1:${process.env.E2E_MOCK_OPENROUTER_PORT ?? 4998}`;
test.beforeEach(async ({ request }) => { await request.post(`${mockOrigin}/__reset`); user = await imagoUser('Reuse test user', { currentAiProvider: DEFAULT_AI_PROVIDER, currentAiModel: DEFAULT_AI_MODEL }); });
test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); if (user) await deleteUsers([user.id, ...extraUsers.splice(0)]); });
async function open(browser: Parameters<typeof freshBrowser>[0], baseURL: string, path: string) {
  const { context, page } = await freshBrowser(browser, baseURL);
  contexts.push(context);
  page.on('response', async response => { if (response.status() >= 400) { console.log('HTTP failure:', response.status(), new URL(response.url()).pathname); if (new URL(response.url()).pathname === '/api/ai/chat') { const body = await response.json().catch(() => ({})) as { error?: string; code?: string }; console.log('Chat refusal:', body.error, body.code); } } });
  page.on('pageerror', error => console.log('Browser error:', error.message.replace(/nonce-[^' ]+/g, 'nonce-REDACTED')));
  page.on('console', message => { if (message.type() === 'error') console.log('Browser console:', message.text().replace(/nonce-[^' ]+/g, 'nonce-REDACTED').replace(/https?:\/\/[^\s'"]+/g, value => { try { const url = new URL(value); return url.origin + url.pathname; } catch { return '[URL]'; } })); });
  await signIn(page, user, path);
  await hydrated(page);
  return page;
}

test('creates through the retained palette, edits with the retained toolbar and persists a document', async ({ browser, baseURL }) => {
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, 'files'));
  await page.getByRole('button', { name: 'New page', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create new page' });
  await expect(dialog).toBeVisible();
  for (const type of ['Document', 'Code', 'Sheet', 'Canvas', 'Channel', 'Task List', 'AI Chat']) {
    await expect(dialog.getByRole('option').filter({ hasText: type }).first()).toBeVisible();
  }
  await dialog.getByRole('option').filter({ hasText: 'Document' }).first().click();
  const name = page.getByPlaceholder('Untitled Document');
  await name.fill('Reuse proof');
  const creation = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/pages');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  const answer = await creation;
  expect(answer.ok()).toBe(true);
  const created = await answer.json() as { id: string };
  await expect(page).toHaveURL(new RegExp(`/files/${created.id}$`));
  const editor = page.locator('.retained-ui .tiptap[contenteditable="true"]').first();
  await expect(editor).toBeVisible();
  const saved = page.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === `/api/pages/${created.id}`);
  await editor.click();
  await page.keyboard.type('Persisted through the retained editor.');
  expect((await saved).ok()).toBe(true);
  await expect.poll(async () => (await db.select({ content: pages.content }).from(pages).where(eq(pages.id, created.id)))[0]?.content).toContain('Persisted through the retained editor.');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByLabel('Account menu', { exact: true }).click();
  await page.getByRole('radio', { name: 'Dark', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const themedEditor = page.locator('.retained-ui.dark').filter({ has: page.locator('.tiptap[contenteditable="true"]') });
  await expect(themedEditor).toBeVisible();
  await expect(editor).toBeVisible();
  await page.keyboard.press('Escape');
  // v3 has no second header bar: Version history lives in the page head's one "…" menu, Page
  // actions, beside the page's rename, move and delete.
  await page.locator('[data-slot="object"]').getByRole('button', { name: 'Page actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Version history', exact: true }).click();
  const history = page.getByRole('dialog', { name: 'Page history' });
  await expect(history).toBeVisible();
  // The sheet lists this page's own activity, starting from its creation.
  await expect(history.getByRole('button', { name: /created the page Reuse proof/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(page.locator('.retained-ui .tiptap').first()).toContainText('Persisted through the retained editor.');
});

test('resolves an object by its actual drive, retaining one shell and one chat', async ({ browser, baseURL }) => {
  const other = await factories.createDrive(user.id, { name: 'Other drive' });
  const crossDrivePage = await factories.createPage(other.id, { type: 'DOCUMENT', title: 'Cross-drive object', content: '<p>Resolved in its own drive.</p>' });
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, 'files'));
  await expect(page.getByRole('complementary', { name: 'Imago', exact: true }).locator('textarea')).toBeEditable();
  const pointerBody = JSON.parse((await browserGet(page, '/api/user/builtin-agents')).body) as { agents: { key: string; title: string; pageId: string | null }[] };
  const agentId = pointerBody.agents.find(agent => agent.title === 'Imago')?.pageId;
  expect(agentId).toBeTruthy();
  await factories.createChatMessage(agentId!, { role: 'assistant', content: `Open @[Cross-drive object](${crossDrivePage.id}:page).` });
  await page.reload();
  await hydrated(page);
  await page.evaluate(() => { document.documentElement.dataset.shellProof = 'kept'; });
  await page.getByRole('complementary', { name: 'Imago', exact: true }).getByRole('link', { name: '@Cross-drive object', exact: true }).click();
  // Opening another drive's page keeps the drive chosen.
  await expect(page).toHaveURL(addressIs(`${imagoPath(other.id, `files/${crossDrivePage.id}`)}?scope=drive%3A${user.homeDriveId}`));
  await expect(page.locator('.retained-ui .tiptap').first()).toContainText('Resolved in its own drive.');
  await expect(page.locator('aside[aria-label="Imago"]')).toHaveCount(1);
  await expect(page.locator('[data-section]')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.dataset.shellProof)).toBe('kept');
});

test('settings and typed object views stay in Imago', async ({ browser, baseURL }) => {
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, 'files'));
  const views = [
    ['CODE', 'example.ts', 'const ported = true;', '.monaco-editor'],
    ['SHEET', 'Numbers', '', '[role="grid"]'],
    ['CANVAS', 'Canvas proof', '<h1>Canvas proof</h1>', 'iframe'],
    // Imago's native list view: its List controls strip over the Tree.
    ['TASK_LIST', 'Tasks proof', '', '[role=toolbar][aria-label="List controls"]'],
    ['CHANNEL', 'Channel proof', '', '[role=log]'],
  ] as const;
  for (const [type, title, content, selector] of views) {
    const object = await factories.createPage(user.homeDriveId, { type, title, content });
    await page.goto(imagoPath(user.homeDriveId, `files/${object.id}`));
    await hydrated(page);
    await expect(page.locator(selector).first()).toBeVisible();
    await expect(page.getByText('Open in classic', { exact: true })).toHaveCount(0);
  }
  // The account's own address is its nav alone beside Imago; Overview opens from the nav.
  await page.goto(imagoAccountPath('overview'));
  // The account overview (v3 settings screen): its single h1 is the account's name.
  await expect(page.getByRole('heading', { level: 1, name: user.name, exact: true })).toBeVisible();
  for (const title of ['Drives', 'Storage', 'Connections', 'Personalization']) {
    await expect(page.getByRole('link').filter({ hasText: title }).first()).toBeVisible();
  }
  await expect(page.getByRole('link', { name: /AI providers/i })).toHaveCount(0);
  // Cross-drive Tasks, Calendar, Activity, Console and Messages live on the rail (ADR 0007 D4).
  for (const section of ['tasks', 'calendar', 'activity', 'agents', 'messages']) {
    await expect(page.locator(`a[href$="/account/${section}"]`)).toHaveCount(0);
  }
  if (process.env.NEXT_PUBLIC_DEPLOYMENT_MODE === 'tenant' || process.env.NEXT_PUBLIC_DEPLOYMENT_MODE === 'onprem') {
    await expect(page.getByRole('link').filter({ hasText: /^Billing/ })).toHaveCount(0);
  }
});

test('an open Canvas reloads committed HTML over Socket.IO without navigating the app', async ({ browser, baseURL, request }) => {
  test.setTimeout(60_000);
  const canvas = await factories.createPage(user.homeDriveId, {
    type: 'CANVAS', title: 'Live canvas', content: '<h1>Original canvas</h1>',
  });
  const { context, page } = await freshBrowser(browser, baseURL!);
  contexts.push(context);
  const socket = watchSocket(page);
  await page.clock.install();
  await signIn(page, user, imagoPath(user.homeDriveId, `files/${canvas.id}`));
  await hydrated(page);
  const preview = page.frameLocator(`iframe[src*="/api/canvas/${canvas.id}/preview"]`);
  await expect(preview.getByRole('heading', { name: 'Original canvas' })).toBeVisible();
  await socket.connected();
  await socket.asked('join_drive', user.homeDriveId);
  // Hold browser timers so the visible-preview fallback cannot perform either reload.
  await page.clock.pauseAt(Date.now() + 500);

  await page.evaluate(() => { document.documentElement.dataset.canvasNavigationProof = 'kept'; });
  const writes = await page.evaluate(async (id) => {
    const { csrfToken } = await (await fetch('/api/auth/csrf')).json();
    return Promise.all(['First edit', 'Second edit'].map(async (heading) => {
      const response = await fetch(`/api/pages/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ content: `<h1>${heading}</h1>` }),
      });
      const body = await response.json() as { contentRevision: number; content: string };
      return { heading, status: response.status, ...body };
    }));
  }, canvas.id);

  // The page service serializes unguarded CLI/API writes on the row. Their
  // save responses must each acknowledge their own body and distinct revision.
  const committed = writes.sort((first, second) => first.contentRevision - second.contentRevision);
  expect(committed.map(({ status }) => status)).toEqual([200, 200]);
  expect(committed[1].contentRevision).toBe(committed[0].contentRevision + 1);
  for (const { content, heading } of committed) expect(content).toBe(`<h1>${heading}</h1>`);
  await socket.receivedPageEvent('page:content-updated', canvas.id, 2);
  await expect(preview.getByRole('heading', { name: committed[1].heading })).toBeVisible();

  const mcp = await mcpPost(request, '/api/mcp/documents', await createMcpToken(user.id), {
    operation: 'replace', pageId: canvas.id, startLine: 1, content: '<h1>MCP edit</h1>',
  });
  expect(mcp.status()).toBe(200);
  await socket.receivedPageEvent('page:content-updated', canvas.id, 3);
  await expect(preview.getByRole('heading', { name: 'MCP edit' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dataset.canvasNavigationProof)).toBe('kept');
});

test('IMG-SET built-in Imago settings use the Home page, user credentials and environment defaults', async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(90_000);
  const savedImage = { id: 'google/gemini-3.1-flash-image-preview', displayName: 'Saved image model' };
  await db.update(users).set({ role: 'admin', imageGenerationModel: savedImage.id }).where(eq(users.id, user.id));
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, 'files'));
  // Use a fixed image catalog so the browser journey can exercise the real settings write offline.
  await page.route('**/api/ai/image-models', route => route.fulfill({
    json: { models: [savedImage], defaultModelName: 'Automatic' },
  }));
  const response = await browserGet(page, '/api/user/builtin-agents');
  const { agents } = JSON.parse(response.body) as { agents: { key: string; pageId: string | null }[] };
  const pageId = agents.find(({ key }) => key === 'imago')?.pageId;
  expect(pageId).toBeTruthy();
  const [assistantPage] = await db.select({ parentId: pages.parentId, type: pages.type })
    .from(pages).where(eq(pages.id, pageId!));
  expect(assistantPage).toEqual({ parentId: null, type: 'AI_CHAT' });

  await page.goto(`${imagoPath(user.homeDriveId, `files/${pageId}`)}?tab=settings&category=access`);
  const object = page.locator('[data-slot="object"]');
  const nav = object.getByRole('navigation', { name: 'Agent settings' });
  await expect(nav.getByRole('button', { name: /preferences/i })).toBeVisible({ timeout: 30_000 });
  await expect(nav.getByRole('button', { name: /^access/i })).toHaveCount(0);
  await expect(object.getByText('Chat model', { exact: true })).toBeVisible();
  await expect(object.getByText('Image model', { exact: true })).toBeVisible();
  await expect(object.getByText('Provider availability', { exact: true })).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByLabel('Account menu', { exact: true }).click();
  await page.getByRole('radio', { name: 'Light', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(object.getByRole('combobox', { name: 'Image model' })).toHaveText(savedImage.displayName);
  await testInfo.attach('imago-settings-light', { body: await object.screenshot(), contentType: 'image/png' });

  const chatProvider = object.getByRole('combobox', { name: 'AI Provider', exact: true });
  const chatModel = object.getByRole('combobox', { name: 'Model', exact: true });
  const nextChatSave = () => page.waitForResponse(answer =>
    answer.request().method() === 'PATCH' && new URL(answer.url()).pathname === '/api/ai/settings');

  await expect(chatProvider).toHaveText('Anthropic');
  await expect(chatModel).toContainText('Claude Haiku');
  await chatProvider.press('Enter');
  const providerSaved = nextChatSave();
  await page.getByRole('option', { name: 'OpenAI', exact: true }).click();
  expect((await providerSaved).ok()).toBe(true);
  await expect(chatProvider).toHaveText('OpenAI');

  await chatModel.press('Enter');
  await expect(page.getByRole('option', { name: /Claude/ })).toHaveCount(0);
  await testInfo.attach('imago-openai-models', { body: await page.getByRole('listbox').screenshot(), contentType: 'image/png' });
  const modelSaved = nextChatSave();
  await page.getByRole('option', { name: 'GPT-6 Luna', exact: true }).click();
  expect((await modelSaved).ok()).toBe(true);

  const imageModel = object.getByRole('combobox', { name: 'Image model' });
  await imageModel.click();
  const imageSaved = page.waitForResponse(answer => answer.request().method() === 'PATCH' && new URL(answer.url()).pathname === '/api/ai/settings/image-model');
  await page.getByRole('option', { name: 'Automatic (default)', exact: true }).click();
  expect((await imageSaved).ok()).toBe(true);

  await page.reload();
  await expect(chatProvider).toHaveText('OpenAI');
  await expect(chatModel).toHaveText('GPT-6 Luna');
  await expect(imageModel).toHaveText('Automatic (default)');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(imagoPath(user.homeDriveId, 'files'));
  await hydrated(page);
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  await chat.getByLabel('Choose agent: Imago', { exact: true }).click();
  const chooser = chat.getByRole('dialog', { name: 'Choose agent', exact: true });
  const paneProvider = chooser.getByRole('button', { name: /^AI Provider(?::|$)/ });
  const paneModel = chooser.getByRole('button', { name: /^Model(?::|$)/ });
  await expect(paneProvider).toHaveAccessibleName('AI Provider: OpenAI');
  await expect(paneModel).toHaveAccessibleName('Model: GPT-6 Luna');
  await testInfo.attach('imago-chat-provider-and-model', { body: await chooser.screenshot(), contentType: 'image/png' });
  await paneProvider.click();
  const paneSaved = nextChatSave();
  await page.getByRole('button', { name: 'Anthropic', exact: true }).click();
  expect((await paneSaved).ok()).toBe(true);
  await expect(paneProvider).toHaveAccessibleName('AI Provider: Anthropic');
  await expect(paneModel).toHaveAccessibleName('Model: Claude Haiku 5.5');

  await page.goto(`${imagoPath(user.homeDriveId, `files/${pageId}`)}?tab=settings&category=behavior`);
  await nav.getByRole('button', { name: /^environments/i }).click();
  await expect(object.getByText('Home', { exact: true })).toBeVisible();
  await expect(object.getByText('Manage Home environments', { exact: true })).toHaveCount(0);

  await page.getByLabel('Account menu', { exact: true }).click();
  await page.getByRole('radio', { name: 'Dark', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 850, height: 760 });
  await page.goto(`${imagoPath(user.homeDriveId, `files/${pageId}`)}?tab=settings&category=accounts`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const dismissChat = page.getByRole('button', { name: 'Dismiss Imago overlay' });
  if (await dismissChat.isVisible()) await dismissChat.click();
  const manage = object.getByRole('link', { name: 'Manage credentials' });
  await expect(manage).toBeVisible();
  await expect(object.getByText('Loading credentials…', { exact: true })).toHaveCount(0);
  await expect(object.getByRole('button', { name: /add account/i })).toHaveCount(0);
  await testInfo.attach('imago-settings-narrow-dark', { body: await object.screenshot(), contentType: 'image/png' });
  await manage.focus();
  await page.keyboard.press('Enter');
  // IMX-1.4: credentials are managed inside Imago, never in classic's /settings.
  await expect(page).toHaveURL(pathnameIs(imagoAccountPath('agent-accounts')), { timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Agent Accounts', exact: true })).toBeVisible();
});

test('an agent’s model persists independently of the account default', async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(90_000);
  const agent = await factories.createPage(user.homeDriveId, {
    type: 'AI_CHAT',
    title: 'Model test agent',
    aiProvider: 'openai',
    aiModel: 'openai/gpt-6-luna',
  });
  const { context, page } = await freshBrowser(browser, baseURL!);
  contexts.push(context);

  const openAgentSettings = async () => {
    await page.goto(`${imagoPath(user.homeDriveId, `files/${agent.id}`)}?tab=settings&category=behavior`);
    await hydrated(page);
    const dismissChat = page.getByRole('button', { name: 'Dismiss Imago overlay' });
    if (await dismissChat.isVisible()) await dismissChat.click();
  };

  const provider = page.getByRole('combobox', { name: 'AI Provider', exact: true });
  const model = page.getByRole('combobox', { name: 'Model', exact: true });
  const nextAgentSave = () => page.waitForResponse(answer =>
    answer.request().method() === 'PATCH' && new URL(answer.url()).pathname === `/api/pages/${agent.id}/agent-config`);

  await signIn(page, user, imagoPath(user.homeDriveId));
  await openAgentSettings();
  await expect(provider).toHaveText('OpenAI');
  await expect(model).toHaveText('GPT-6 Luna');
  await provider.click();
  await page.getByRole('option', { name: 'Anthropic', exact: true }).click();
  await expect(model).toContainText('Claude');
  await testInfo.attach('agent-provider-and-model', { body: await page.screenshot(), contentType: 'image/png' });
  const providerSaved = nextAgentSave();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await providerSaved).ok()).toBe(true);

  await page.setViewportSize({ width: 850, height: 760 });
  await openAgentSettings();
  await expect(provider).toHaveText('Anthropic');
  await model.click();
  await expect(page.getByRole('option', { name: /GPT-6 Luna/ })).toHaveCount(0);
  await page.getByRole('option', { name: 'Claude Haiku 4.5', exact: true }).click();
  await testInfo.attach('agent-provider-and-model-narrow', { body: await page.screenshot(), contentType: 'image/png' });
  const modelSaved = nextAgentSave();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await modelSaved).ok()).toBe(true);
  await openAgentSettings();
  await expect(model).toHaveText('Claude Haiku 4.5');

  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(imagoAccountPath('ai'));
  await hydrated(page);
  await expect(provider).toHaveText('Anthropic');
  await expect(model).toHaveText('Claude Haiku 5.5');
  const providerBox = await provider.boundingBox();
  const modelBox = await model.boundingBox();
  expect(providerBox).not.toBeNull();
  expect(modelBox).not.toBeNull();
  expect(modelBox!.y).toBeGreaterThan(providerBox!.y + providerBox!.height);
  const paidModel = page.getByRole('option', { name: /Paid plan/ }).first();
  await model.click();
  await expect(paidModel).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await testInfo.attach('account-default-narrow', { body: await page.screenshot(), contentType: 'image/png' });
});

test('read-only members cannot edit document or canvas, including while permissions are loading', async ({ browser, baseURL }) => {
  const reader = await imagoUser('Read-only member'); extraUsers.push(reader.id);
  await factories.createDriveMember(user.homeDriveId, reader.id, { role: 'MEMBER' });
  const doc = await factories.createPage(user.homeDriveId, { type: 'DOCUMENT', title: 'Read-only document', content: '<p>Protected content.</p>' });
  const canvas = await factories.createPage(user.homeDriveId, { type: 'CANVAS', title: 'Read-only canvas', content: '<h1>Protected canvas</h1>' });
  await factories.createPagePermission(doc.id, reader.id);
  await factories.createPagePermission(canvas.id, reader.id);
  const { context, page } = await freshBrowser(browser, baseURL!); contexts.push(context);
  let release: (() => void) | undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/pages/${doc.id}/permissions/check*`, async route => { await held; await route.continue(); });
  const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'PATCH' && new URL(request.url()).pathname === `/api/pages/${doc.id}`) writes.push(request.url()); });
  await signIn(page, reader, imagoPath(user.homeDriveId, `files/${doc.id}`));
  await expect(page.locator('.retained-ui .tiptap').first()).toBeVisible();
  await expect(page.locator('.retained-ui .tiptap').first()).toHaveAttribute('contenteditable', 'false');
  release!();
  await expect(page.getByText("You don't have permission to edit this document", { exact: true })).toBeVisible();
  await page.locator('.retained-ui .tiptap').first().click(); await page.keyboard.type('Attempted mutation');
  expect(writes).toEqual([]);
  await page.goto(imagoPath(user.homeDriveId, `files/${canvas.id}`));
  await expect(page.getByRole('tab', { name: 'Settings', exact: true })).toBeDisabled();
  await expect(page.getByRole('tab', { name: 'View', exact: true })).toBeEnabled();
  await expect(page.getByRole('tab', { name: 'Code', exact: true })).toBeEnabled();
  await expect(page.locator('iframe').first()).toBeVisible();
});

test('a revoked session refuses a retained editor write and returns to public sign-in', async ({ browser, baseURL }) => {
  const doc = await factories.createPage(user.homeDriveId, { type: 'DOCUMENT', title: 'Session boundary', content: '<p>Protected before revocation.</p>' });
  const path = imagoPath(user.homeDriveId, `files/${doc.id}`);
  const page = await open(browser, baseURL!, path);
  const editor = page.locator('.retained-ui .tiptap').first();
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await expect(editor).toContainText('Protected before revocation.');
  await expect(page.getByRole('complementary', { name: 'Imago', exact: true }).locator('textarea')).toBeEditable();
  let releaseWrite: () => void = () => {};
  let noteWrite: () => void = () => {};
  const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const writeSeen = new Promise<void>(resolve => { noteWrite = resolve; });
  await page.route(url => url.pathname === `/api/pages/${doc.id}`, async route => {
    const request = route.request();
    const body = request.method() === 'PATCH' ? request.postDataJSON() as { content?: unknown } : null;
    if (typeof body?.content === 'string' && body.content.includes('Refused after revocation.')) {
      noteWrite();
      await writeGate;
    }
    await route.continue();
  });
  try {
    const refused = page.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === `/api/pages/${doc.id}` && response.status() === 401);
    await editor.click();
    await page.keyboard.type(' Refused after revocation.');
    await writeSeen;
    // Invalidate this fixture user's sessions/devices before the real write reaches
    // the server. No fabricated response or auth-expired event is used.
    await db.update(users).set({ tokenVersion: sql`${users.tokenVersion} + 1` }).where(eq(users.id, user.id));
    await db.update(sessions).set({ revokedAt: new Date(), revokedReason: 'e2e-revocation' }).where(eq(sessions.userId, user.id));
    releaseWrite();
    expect((await refused).status()).toBe(401);
    await page.waitForURL(url => url.pathname === '/auth/signin');
    expect(new URL(page.url()).searchParams.get('next')).toBe(path);
    expect((await db.select({ content: pages.content }).from(pages).where(eq(pages.id, doc.id)))[0]?.content).not.toContain('Refused after revocation.');
  } finally {
    releaseWrite();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

/** Find in Page from the keyboard: the page's own strip opens, counts one match and marks it. */
const findsOnce = async (page: Page, text: string) => {
  const object = page.locator('[data-slot="object"]');
  await page.keyboard.press('ControlOrMeta+f');
  const strip = object.getByRole('toolbar', { name: 'Find in page', exact: true });
  await expect(strip.getByRole('textbox', { name: 'Find', exact: true })).toBeFocused();
  await page.keyboard.type(text);
  await expect(strip).toContainText('1 of 1');
  await expect(object.locator('.find-highlight-current')).toContainText(text);
  await page.keyboard.press('Escape');
  await expect(strip).toHaveCount(0);
};

test('retained channel controls send, edit, quote and reply through the existing APIs', async ({ browser, baseURL }) => {
  const channel = await factories.createPage(user.homeDriveId, { type: 'CHANNEL', title: 'Interaction channel' });
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, `files/${channel.id}`));
  const object = page.locator('[data-slot="object"]');
  const composer = object.getByRole('combobox');
  await expect(composer).toBeEditable();
  const sent = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/channels/${channel.id}/messages`);
  await composer.fill('Original retained message');
  await composer.press('Enter');
  const response = await sent;
  expect(response.ok()).toBe(true);
  await expect(object.getByText('Original retained message', { exact: true })).toBeVisible();
  await object.getByText('Original retained message', { exact: true }).hover();
  await object.getByRole('button', { name: 'Message options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const edit = object.getByRole('textbox');
  await edit.fill('Edited retained message');
  const patched = page.waitForResponse(answer => answer.request().method() === 'PATCH' && new URL(answer.url()).pathname.startsWith(`/api/channels/${channel.id}/messages/`));
  await object.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await patched).ok()).toBe(true);
  await expect(object.getByText('Edited retained message', { exact: true })).toBeVisible();
  await object.getByText('Edited retained message', { exact: true }).hover();
  await object.getByRole('button', { name: 'Quote reply', exact: true }).click();
  await composer.fill('Quoted retained response');
  await composer.press('Enter');
  await expect(object.getByText('Quoted retained response', { exact: true })).toBeVisible();
  await object.getByText('Edited retained message', { exact: true }).first().hover();
  await object.getByRole('button', { name: 'Reply in thread', exact: true }).first().click();
  const thread = page.getByRole('complementary', { name: 'Thread', exact: true });
  await expect(thread).toBeVisible();
  await thread.getByRole('combobox').fill('A persisted threaded reply');
  await thread.getByRole('combobox').press('Enter');
  await expect(thread.getByText('A persisted threaded reply', { exact: true })).toBeVisible();
  await thread.getByRole('button', { name: 'Close thread', exact: true }).click();
  await object.getByText('Edited retained message', { exact: true }).first().hover();
  await object.getByRole('button', { name: 'Add reaction', exact: true }).first().click();
  await page.getByRole('button', { name: '👍', exact: true }).first().click();
  await expect(object.getByRole('button', { name: /👍/ }).first()).toBeVisible();
  await page.reload();
  await expect(object.getByText('Edited retained message', { exact: true }).first()).toBeVisible();
  await expect(object.getByText('Quoted retained response', { exact: true })).toBeVisible();
  await findsOnce(page, 'Quoted retained response');
});

test('one rich chat input sends and keeps its unsent draft through native object navigation', async ({ browser, baseURL }) => {
  const doc = await factories.createPage(user.homeDriveId, { type: 'DOCUMENT', title: 'Chat context proof', content: '<p>Context stays native.</p>' });
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, 'files'));
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  const composer = chat.locator('textarea');
  await expect(composer).toBeEditable();
  await composer.fill('Hello from the retained chat input');
  await chat.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(chat.getByText('pong', { exact: true })).toBeVisible({ timeout: 30_000 });
  await composer.fill('An unsent persistent draft');
  await page.evaluate(() => { document.documentElement.dataset.shellProof = 'kept'; });
  await page.locator('[data-slot="list"]').getByText('Chat context proof', { exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/files/${doc.id}$`));
  await expect(composer).toHaveValue('An unsent persistent draft');
  expect(await page.evaluate(() => document.documentElement.dataset.shellProof)).toBe('kept');
  await expect(chat).toHaveCount(1);
  await expect(chat.locator('textarea')).toHaveCount(1);
});

test('opening and abandoning new chat drafts creates no conversations before the first send', async ({ browser, baseURL }) => {
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId));
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  const input = chat.locator('textarea');
  await expect(input).toBeEditable();
  const roster = JSON.parse((await browserGet(page, '/api/user/builtin-agents')).body) as { agents: { title: string; pageId: string | null }[] };
  const agentId = roster.agents.find(agent => agent.title === 'Imago')?.pageId;
  expect(agentId).toBeTruthy();
  const rows = () => db.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.userId, user.id), eq(conversations.contextId, agentId!)));
  expect(await rows()).toHaveLength(0);
  const creations: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/ai/page-agents/${agentId}/conversations`) creations.push(request.url());
  });
  for (let i = 0; i < 3; i++) {
    await chat.getByRole('button', { name: 'New chat', exact: true }).click();
    await input.fill('An abandoned draft');
    await chat.getByRole('button', { name: 'New chat', exact: true }).click();
    await expect(input).toHaveValue('An abandoned draft');
    await input.fill('');
  }
  expect(creations).toHaveLength(0);
  expect(await rows()).toHaveLength(0);
  const admitted = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/ai/chat');
  await input.fill('The first real send');
  await input.press('Enter');
  expect((await admitted).ok()).toBe(true);
  await expect(chat.locator('[data-role="assistant"]')).toContainText('pong');
  expect(creations).toHaveLength(1);
  expect(await rows()).toHaveLength(1);
  await page.reload();
  await expect(chat.locator('[data-role="user"]')).toContainText('The first real send');
});

test('mention and command pickers insert references and keep native navigation', async ({ browser, baseURL }) => {
  const mentionTarget = await factories.createPage(user.homeDriveId, { type: 'DOCUMENT', title: 'Mention proof', content: '<p>Mention target.</p>' });
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId));
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  const composer = chat.locator('textarea');
  await expect(composer).toBeEditable();
  await composer.fill('@');
  const mention = page.locator('#retained-portals [data-retained-picker="mention"]');
  await expect(mention).toBeVisible();
  await mention.getByPlaceholder('Search mentions...').fill('Mention proof');
  await mention.getByRole('option').filter({ hasText: 'Mention proof' }).first().click();
  await expect(composer).toHaveValue(/Mention proof/);
  await expect(mention).toHaveCount(0);
  await composer.fill('/');
  const commands = page.locator('#retained-portals [data-retained-picker="command"]');
  await expect(commands).toBeVisible();
  await commands.getByRole('option', { name: /^\/plan,/ }).click();
  await expect(composer).toHaveValue(/\/plan/);
  await expect(commands).toHaveCount(0);
  // Built-in commands remain available even without personal commands, so
  // exercise Commands settings through its actual retained navigation card.
  await composer.fill('');
  await page.goto(imagoAccountPath());
  await hydrated(page);
  // v3's account nav and its card both link here; the nav row's name is exactly "Commands".
  const settingsLink = page.getByRole('link', { name: 'Commands', exact: true });
  await expect(settingsLink).toBeVisible();
  await page.evaluate(() => { document.documentElement.dataset.pickerShellProof = 'kept'; });
  await settingsLink.click();
  await expect(page).toHaveURL(addressIs(imagoAccountPath('commands')));
  expect(await page.evaluate(() => document.documentElement.dataset.pickerShellProof)).toBe('kept');
  await expect(chat).toHaveCount(1);
  const editorPage = await factories.createPage(user.homeDriveId, { type: 'DOCUMENT', title: 'Editor mention proof', content: '<p>Insert a reference: </p>' });
  await page.goto(imagoPath(user.homeDriveId, `files/${editorPage.id}`));
  const editor = page.locator('[data-slot="object"] .tiptap[contenteditable="true"]');
  await expect(editor).toBeEditable();
  await expect(editor).toContainText('Insert a reference:');
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' @Mention proof');
  const editorMention = page.locator('#retained-portals [data-retained-picker="editor-mention"]');
  await expect(editorMention).toBeVisible();
  await editorMention.getByRole('option').filter({ has: page.getByText('Mention proof', { exact: true }) }).click();
  await expect(editor.locator(`[data-page-id="${mentionTarget.id}"]`)).toContainText('Mention proof');
  await expect.poll(async () => (await db.select({ content: pages.content }).from(pages).where(eq(pages.id, editorPage.id)))[0]?.content).toContain(`data-page-id="${mentionTarget.id}"`);
});

test('code, sheet and canvas edits persist through their original editors', async ({ browser, baseURL }) => {
  const code = await factories.createPage(user.homeDriveId, { type: 'CODE', title: 'saved.ts', content: 'const before = true;' });
  const sheet = await factories.createPage(user.homeDriveId, { type: 'SHEET', title: 'Saved numbers' });
  const canvas = await factories.createPage(user.homeDriveId, { type: 'CANVAS', title: 'Saved canvas', content: '<h1>Before</h1>' });
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, `files/${code.id}`));
  const input = page.locator('[data-slot="object"] .monaco-editor textarea');
  await expect(input).toBeEditable();
  await input.focus(); await page.keyboard.press('Control+A'); await page.keyboard.type('const after = 42;');
  await expect.poll(async () => (await db.select({ content: pages.content }).from(pages).where(eq(pages.id, code.id)))[0]?.content).toBe('const after = 42;');
  await page.goto(imagoPath(user.homeDriveId, `files/${sheet.id}`));
  const formula = page.getByRole('textbox', { name: 'Formula', exact: true });
  await expect(formula).toBeEditable();
  await formula.fill('123'); await formula.press('Enter'); await formula.blur();
  await expect.poll(async () => (JSON.parse((await browserGet(page, `/api/pages/${sheet.id}`)).body) as { content: string }).content, { timeout: 15_000 }).toContain('123');
  await page.reload(); await expect(page.getByRole('grid').first()).toContainText('123');
  await findsOnce(page, '123');
  await page.goto(imagoPath(user.homeDriveId, `files/${canvas.id}`));
  await page.getByRole('tab', { name: 'Code', exact: true }).click();
  await expect(input).toBeEditable();
  await expect(page.locator('[data-slot="object"] .view-lines')).toContainText('<h1>Before</h1>');
  await input.focus(); await page.keyboard.press('Control+A'); await page.keyboard.type('After canvas edit');
  await expect.poll(async () => (await db.select({ content: pages.content }).from(pages).where(eq(pages.id, canvas.id)))[0]?.content).toBe('After canvas edit');
  await page.getByRole('tab', { name: 'View', exact: true }).click();
  const preview = await browserGet(page, `/api/canvas/${canvas.id}/preview`);
  expect(preview.body).toContain('After canvas edit');
  expect(preview.coep).toBe('credentialless');
  await expect(page.locator('[data-slot="object"] iframe')).toHaveCount(1);
  await expect(page.frameLocator('[data-slot="object"] iframe').getByText('After canvas edit', { exact: true })).toBeVisible();
});

test('uploads a file through the retained palette and opens its specialized viewer', async ({ browser, baseURL }) => {
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, 'files'));
  await page.getByRole('button', { name: 'New page', exact: true }).click();
  await page.getByRole('dialog', { name: 'Create new page' }).getByRole('option').filter({ hasText: 'File' }).first().click();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=', 'base64');
  // The app refuses bytes another user has already stored, so a retry, with its new user, needs its own.
  // A PNG ends at its IEND chunk; readers ignore what follows.
  const buffer = Buffer.concat([png, Buffer.from(user.id)]);
  await page.locator('#retained-portals input[type="file"]').setInputFiles({ name: 'reuse-proof.png', mimeType: 'image/png', buffer });
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await expect(page).toHaveURL(/\/files\/[^/]+$/, { timeout: 30_000 });
  await expect(page.locator('[data-slot="object"] img').first()).toBeVisible();
  await expect(page.getByText('Open in classic', { exact: true })).toHaveCount(0);
});

test('the Console multiplexes chats in its panes and drive configuration remains native', async ({ browser, baseURL }) => {
  // Open the team's Console. All drives also lists the session later.
  const drive = await factories.createDrive(user.id, { name: 'Console proof drive' });
  const support = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Support proof', aiProvider: DEFAULT_AI_PROVIDER, aiModel: DEFAULT_AI_MODEL });
  const page = await open(browser, baseURL!, imagoPath(drive.id, 'agents'));
  // On a drive the Console's sessions are its left pane (classic's Agents sidebar); with no
  // session open Imago holds the middle beside it.
  const sessions = page.getByRole('region', { name: 'Console: sessions', exact: true });
  await expect(sessions.getByRole('button', { name: 'New session', exact: true })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Imago', exact: true })).toHaveCount(1);
  await expect(page.getByRole('toolbar', { name: 'Session', exact: true })).toHaveCount(0);
  await sessions.getByRole('button', { name: 'New session', exact: true }).click();
  const palette = page.getByRole('dialog', { name: 'New session', exact: true });
  await palette.getByRole('option').filter({ hasText: 'Support proof' }).first().click();
  const name = page.getByRole('dialog', { name: 'Name your session', exact: true }).getByRole('textbox', { name: 'Session name', exact: true });
  await name.fill('Native agent session');
  const created = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/agent-workspaces');
  await name.press('Enter');
  const createdResponse = await created;
  expect(createdResponse.ok()).toBe(true);
  const workspace = await createdResponse.json() as { conversationId: string };
  await expect(sessions).toContainText('Native agent session');
  // The session opens under its own bar, and its first conversation is a real chat in a pane
  // of the grid — not a hand-off to Imago's column.
  const bar = page.getByRole('toolbar', { name: 'Session', exact: true });
  await expect(bar).toContainText('Native agent session');
  const sessionInput = page.locator('[data-slot="object"]').getByLabel('Message Support proof', { exact: true });
  await expect(sessionInput).toHaveCount(1);
  await expect(page.getByRole('complementary', { name: 'Imago', exact: true }).getByLabel('Message Support proof', { exact: true })).toHaveCount(0);
  await expect(sessionInput).toBeEditable();
  const sent = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/ai/chat');
  await sessionInput.fill('A real workspace conversation turn');
  // Sending waits until the chat knows who pays (JOURNEYS-2); Enter before then is held until it does.
  await expect(page.locator('[data-slot="object"]').getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  await sessionInput.press('Enter');
  const admitted = await sent;
  expect(admitted.ok()).toBe(true);
  expect(admitted.request().postDataJSON()).toMatchObject({ conversationId: workspace.conversationId, chatId: support.id });
  await expect(page.locator('[data-slot="object"]')).toContainText('pong');
  // Add pane opens the picker beside it, where a second agent's chat can sit side by side.
  await bar.getByRole('button', { name: 'Add pane', exact: true }).click();
  await expect(page.locator('[data-slot="object"]').getByText('Open in this pane', { exact: true })).toBeVisible();
  // Closing the session hands the middle back to Imago and ends nothing.
  await bar.getByRole('button', { name: 'Close session', exact: true }).click();
  await expect(bar).toHaveCount(0);
  await expect(sessions).toContainText('Native agent session');
  // Home is private. All drives lists the same session under the team's drive.
  await page.goto(imagoPath(user.homeDriveId, 'agents'));
  await expect(page.getByRole('button', { name: 'Showing Home', exact: true })).toBeVisible();
  await expect(sessions).toContainText('No sessions in this drive yet', { timeout: 15_000 });
  await page.goto(imagoAllDrivesPath(user.homeDriveId, 'agents'));
  await expect(page.getByRole('button', { name: 'Showing all drives', exact: true })).toBeVisible();
  await expect(sessions).toContainText('Console proof drive');
  await expect(sessions).toContainText('Native agent session');
  await page.goto(imagoPath(user.homeDriveId, 'settings/integrations'));
  await expect(page.getByText('No integrations connected to this drive.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog', { name: 'Connect Integration', exact: true }).getByRole('button', { name: /^GitHub/ }).click();
  const connection = page.getByRole('dialog', { name: 'Connect GitHub', exact: true });
  await expect(connection.getByLabel('Connection Name', { exact: true })).toBeEditable();
  await expect(connection.getByRole('button', { name: 'Authorize', exact: true })).toBeEnabled();
  await connection.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(connection).toHaveCount(0);
});

test('sheet permissions also stay read-only while loading and after a view-only grant', async ({ browser, baseURL }) => {
  const reader = await imagoUser('Sheet reader'); extraUsers.push(reader.id);
  await factories.createDriveMember(user.homeDriveId, reader.id, { role: 'MEMBER' });
  const sheet = await factories.createPage(user.homeDriveId, { type: 'SHEET', title: 'Protected sheet' });
  await factories.createPagePermission(sheet.id, reader.id);
  const { context, page } = await freshBrowser(browser, baseURL!); contexts.push(context);
  let release: (() => void) | undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/pages/${sheet.id}/permissions/check*`, async route => { await held; await route.continue(); });
  await signIn(page, reader, imagoPath(user.homeDriveId, `files/${sheet.id}`));
  const formula = page.getByRole('textbox', { name: 'Formula', exact: true });
  await expect(formula).toBeDisabled();
  release!();
  await expect(page.getByText("You don't have permission to edit this sheet", { exact: true })).toBeVisible();
  await expect(formula).toBeDisabled();
});

test('chat attachments survive navigation and persist as rendered file parts', async ({ browser, baseURL }) => {
  test.setTimeout(60_000);
  const doc = await factories.createPage(user.homeDriveId, { type: 'DOCUMENT', title: 'Attachment context', content: '<p>Native attachment context.</p>' });
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, 'files'));
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  const composer = chat.locator('textarea');
  await expect(composer).toBeEditable();
  await expect(chat.getByRole('button', { name: 'Attach images', exact: true })).toBeEnabled();
  await chat.locator('input[type="file"]').first().setInputFiles({ name: 'chat-proof.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=', 'base64') });
  await expect(chat.getByRole('button', { name: 'Remove chat-proof.png' })).toBeVisible();
  await page.locator('[data-slot="list"]').getByText('Attachment context', { exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/files/${doc.id}$`));
  await expect(chat.getByRole('button', { name: 'Remove chat-proof.png' })).toBeVisible();
  const request = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/ai/chat');
  await composer.fill('Inspect the attached image');
  await chat.getByRole('button', { name: 'Send message', exact: true }).click();
  const body = (await request).postDataJSON() as { messages: { role: string; parts: { type: string; mediaType?: string }[] }[] };
  expect(body.messages[body.messages.length - 1]?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'file', mediaType: 'image/png' })]));
  // The real upload and message pipeline stores/renders the file part. The local
  // storage IP is intentionally refused by the model SDK's SSRF guard; no bypass.
  await expect(chat.getByRole('button', { name: 'chat-proof.png', exact: true })).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Remove chat-proof.png' })).toHaveCount(0);
  const stop = chat.getByRole('button', { name: 'Stop generating', exact: true });
  if (await stop.isVisible()) await stop.click();
  await expect(stop).toHaveCount(0);
});

test('queued text dispatches after the current live stream finishes', async ({ browser, baseURL }) => {
  test.setTimeout(60_000);
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, 'files'));
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  const composer = chat.locator('textarea');
  await expect(composer).toBeEditable();
  const mock = mockOrigin;
  await page.request.post(`${mock}/__reset`);
  await page.request.post(`${mock}/__stream-config`, { data: { mode: 'held' } });
  await composer.fill('Hold this reply');
  await chat.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(async () => (await (await page.request.get(`${mock}/__streams`)).json() as { held: number }).held).toBe(1);
  await composer.fill('Queued through the retained input');
  await chat.getByRole('button', { name: 'Queue message', exact: true }).click();
  await expect(composer).toHaveValue('');
  await expect(chat.getByRole('list', { name: 'Queued messages' })).toContainText('Queued through the retained input');
  await page.request.post(`${mock}/__stream-config`, { data: { mode: 'instant' } });
  await page.request.post(`${mock}/__release-stream`);
  await expect.poll(async () => (await (await page.request.get(`${mock}/__calls`)).json() as { count: number }).count, { timeout: 30_000 }).toBe(2);
  await expect(chat.getByRole('list', { name: 'Queued messages' })).toHaveCount(0);
});

/** The native task list's List controls strip, in the object slot. */
const taskStrip = (page: Page) => page.locator('[data-slot="object"]').getByRole('toolbar', { name: 'List controls', exact: true });

/** Adds a root task from the strip's "+ Task", which opens the Tree's "Add task" field; resolves with what apps/web created. */
async function addTaskFromStrip(page: Page, listId: string, title: string): Promise<{ id: string; pageId: string }> {
  const object = page.locator('[data-slot="object"]');
  await taskStrip(page).getByRole('button', { name: 'Task', exact: true }).click();
  const input = object.getByRole('textbox', { name: 'Add task', exact: true });
  await expect(input).toBeFocused();
  const creation = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/pages/${listId}/tasks`);
  await input.fill(title); await input.press('Enter');
  const created = await creation;
  expect(created.status()).toBe(201);
  await input.press('Escape');
  const task = await created.json() as { id: string; pageId: string };
  await expect(object.locator(`[data-task="${task.id}"]`)).toBeVisible();
  return task;
}

test('a task list opened from Files is the native view, and its task creation and completion persist', async ({ browser, baseURL }) => {
  const list = await factories.createPage(user.homeDriveId, { type: 'TASK_LIST', title: 'Interactive tasks' });
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, `files/${list.id}`));
  const object = page.locator('[data-slot="object"]');
  // Nothing of classic's retained Table/Kanban list is mounted any more.
  await expect(taskStrip(page).getByRole('radiogroup', { name: 'View', exact: true }).getByRole('radio', { name: 'Tree', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(object.locator('[data-task-id]')).toHaveCount(0);
  const task = await addTaskFromStrip(page, list.id, 'Complete native task');
  const patch = page.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === `/api/pages/${list.id}/tasks/${task.id}`);
  await object.getByRole('checkbox', { name: 'Complete Complete native task', exact: true }).click();
  expect((await patch).ok()).toBe(true);
  await page.reload();
  await hydrated(page);
  await expect(object.getByRole('checkbox', { name: 'Complete Complete native task', exact: true })).toHaveAttribute('aria-checked', 'true');
});

test('task agent triggers save, survive reload and remove through the retained dialog', async ({ browser, baseURL }) => {
  const list = await factories.createPage(user.homeDriveId, { type: 'TASK_LIST', title: 'Trigger tasks' });
  const agent = await factories.createPage(user.homeDriveId, { type: 'AI_CHAT', title: 'Trigger proof agent' });
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, `tasks/${list.id}`));
  const object = page.locator('[data-slot="object"]');
  const task = await addTaskFromStrip(page, list.id, 'Task with a trigger');
  const triggersPath = `/api/tasks/${task.id}/triggers`;
  // The native detail's Automations section opens classic's retained trigger dialog.
  await object.getByRole('link', { name: 'Task with a trigger', exact: true }).click();
  await page.waitForURL(url => url.pathname === imagoPath(user.homeDriveId, `tasks/${task.pageId}`));
  const openTriggers = async () => {
    await page.getByRole('article', { name: 'Task with a trigger', exact: true })
      .getByRole('region', { name: 'Automations', exact: true })
      .getByRole('button', { name: /^On completion → / }).click();
  };
  await openTriggers();
  const dialog = page.getByRole('dialog', { name: 'Agent triggers', exact: true });
  const completion = dialog.getByRole('switch', { name: 'Run when task is completed', exact: true });
  await expect(completion).toBeEnabled();
  await expect(dialog.getByRole('switch', { name: 'Run when due date arrives', exact: true })).toBeDisabled();
  await completion.click();
  await dialog.getByRole('combobox').click();
  await page.getByRole('option', { name: 'Trigger proof agent', exact: true }).click();
  const prompt = dialog.getByPlaceholder('What should the agent do when the task is completed?');
  await prompt.fill('Summarize the completed task.');
  const saved = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === triggersPath);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await saved).ok()).toBe(true);
  await expect(dialog.getByRole('button', { name: 'Update', exact: true })).toBeVisible();
  const stored = JSON.parse((await browserGet(page, triggersPath)).body) as { triggers: { agentPageId: string; triggerType: string; prompt: string; isEnabled: boolean }[] };
  expect(stored.triggers).toEqual([expect.objectContaining({ agentPageId: agent.id, triggerType: 'completion', prompt: 'Summarize the completed task.', isEnabled: true })]);
  await page.reload();
  await hydrated(page);
  await openTriggers();
  await expect(completion).toBeChecked();
  await expect(prompt).toHaveValue('Summarize the completed task.');
  await expect(dialog.getByRole('combobox')).toHaveText('Trigger proof agent');
  const removed = page.waitForResponse(response => response.request().method() === 'DELETE' && new URL(response.url()).pathname === `${triggersPath}/completion`);
  await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  expect((await removed).ok()).toBe(true);
  await expect(completion).not.toBeChecked();
  // Canonical DELETE preserves the trigger record and disables its workflow.
  expect(JSON.parse((await browserGet(page, triggersPath)).body)).toMatchObject({
    triggers: [expect.objectContaining({ agentPageId: agent.id, triggerType: 'completion', isEnabled: false, nextRunAt: null, lastFireError: 'Disabled by user' })],
  });

  // A read-only member opens the same task: no Delete while their permission loads or after,
  // no Automations (the triggers route refuses them), and the route says so itself.
  const reader = await imagoUser('Trigger read-only member'); extraUsers.push(reader.id);
  await factories.createDriveMember(user.homeDriveId, reader.id, { role: 'MEMBER' });
  await factories.createPagePermission(list.id, reader.id);
  await factories.createPagePermission(task.pageId, reader.id);
  const viewer = await freshBrowser(browser, baseURL!); contexts.push(viewer.context);
  let releasePermission: () => void = () => {};
  let notePermission: () => void = () => {};
  const permissionGate = new Promise<void>(resolve => { releasePermission = resolve; });
  const permissionSeen = new Promise<void>(resolve => { notePermission = resolve; });
  const permissionPath = `/api/pages/${list.id}/permissions/check`;
  await viewer.page.route(url => url.pathname === permissionPath, async route => {
    notePermission();
    await permissionGate;
    await route.continue();
  });
  try {
    const refusedTriggers = viewer.page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === triggersPath);
    await signIn(viewer.page, reader, imagoPath(user.homeDriveId, `tasks/${task.pageId}`));
    await hydrated(viewer.page);
    const readOnly = viewer.page.getByRole('article', { name: 'Task with a trigger', exact: true });
    await expect(readOnly).toBeVisible();
    await permissionSeen;
    expect((await refusedTriggers).status()).toBe(403);
    const assertReadOnly = async () => {
      await expect(readOnly.getByRole('region', { name: 'Automations', exact: true })).toHaveCount(0);
      await expect(viewer.page.getByRole('button', { name: 'Delete task', exact: true })).toHaveCount(0);
    };
    await assertReadOnly();
    const checked = viewer.page.waitForResponse(response => new URL(response.url()).pathname === permissionPath);
    releasePermission();
    expect((await checked).ok()).toBe(true);
    await assertReadOnly();
    await expect(viewer.page.getByRole('dialog', { name: 'Agent triggers', exact: true })).toHaveCount(0);
    const refusedRead = await viewer.page.evaluate(async path => (await fetch(path, { credentials: 'same-origin' })).status, triggersPath);
    expect(refusedRead).toBe(403);
  } finally {
    releasePermission();
    await viewer.page.unrouteAll({ behavior: 'wait' });
  }
});

test('direct messaging creates a destination and sends through native conversation controls', async ({ browser, baseURL }) => {
  const recipient = await imagoUser('Reuse recipient'); extraUsers.push(recipient.id);
  await factories.createDriveMember(user.homeDriveId, recipient.id, { role: 'MEMBER' });
  const page = await open(browser, baseURL!, imagoDmPath('new'));
  const object = page.locator('[data-slot="object"]');
  // C-DM-New (IMC-4.7): search people, pick the row, then "Message <first name>".
  await object.getByRole('textbox', { name: 'Search people' }).fill('Reuse recipient');
  await object.getByRole('option').filter({ hasText: 'Reuse recipient' }).click();
  await object.getByRole('button', { name: 'Message Reuse', exact: true }).click();
  // The new conversation's own address, not the "new" screen it was started from.
  await expect(page).toHaveURL(({ pathname, search }) => new RegExp(`^${imagoDmPath('(?!new$)[^/?]+')}$`).test(`${pathname}${search}`));
  const input = object.getByRole('combobox');
  await expect(input).toBeEditable();
  const sent = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.includes('/api/messages/'));
  await input.fill('A direct message from Imago'); await input.press('Enter');
  expect((await sent).ok()).toBe(true);
  await expect(input).toHaveValue('');
  await expect(object.locator('p').filter({ hasText: 'A direct message from Imago' })).toBeVisible();
  await page.reload();
  await expect(object.locator('p').filter({ hasText: 'A direct message from Imago' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Imago', exact: true })).toHaveCount(1);
});

test('sharing controls grant a real view permission and preserve the reader boundary', async ({ browser, baseURL }) => {
  const reader = await imagoUser('Shared document reader'); extraUsers.push(reader.id);
  const sharedDrive = await factories.createDrive(user.id, { name: 'Shareable workspace' });
  await factories.createDriveMember(sharedDrive.id, reader.id, { role: 'MEMBER' });
  const doc = await factories.createPage(sharedDrive.id, { type: 'DOCUMENT', title: 'UI shared document', content: '<p>Shared through native controls.</p>', isPrivate: true });
  const page = await open(browser, baseURL!, imagoPath(sharedDrive.id, `files/${doc.id}`));
  await page.locator('[data-slot="object"]').getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const sharedPath = imagoPath(sharedDrive.id, `files/${doc.id}`);
  await expect(dialog.getByLabel('Page link', { exact: true })).toHaveValue(`${new URL(baseURL!).origin}${sharedPath}`);
  const row = await db.query.users.findFirst({ where: eq(users.id, reader.id), columns: { email: true } });
  await dialog.getByPlaceholder('Add people by email...').fill(row!.email);
  const grant = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/pages/${doc.id}/permissions`);
  await dialog.getByRole('button', { name: 'Grant Access', exact: true }).click();
  expect((await grant).ok()).toBe(true);
  const fresh = await freshBrowser(browser, baseURL!); contexts.push(fresh.context);
  await signIn(fresh.page, reader, new URL(await dialog.getByLabel('Page link', { exact: true }).inputValue()).pathname);
  const editor = fresh.page.locator('.retained-ui .tiptap').first();
  await expect(editor).toContainText('Shared through native controls.');
  await expect(editor).toHaveAttribute('contenteditable', 'false');
});

test('interactive questions render and resume through the existing authorized chat pipeline', async ({ browser, baseURL }) => {
  test.setTimeout(60_000);
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, 'files'));
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  const composer = chat.locator('textarea');
  await expect(composer).toBeEditable();
  const mock = mockOrigin;
  await page.request.post(`${mock}/__next-tool`, { data: { name: 'ask_user', arguments: { questions: [{ header: 'Choice', question: 'Which response should the test choose?', options: [{ label: 'First response' }, { label: 'Second response' }] }] } } });
  await composer.fill('Ask an interactive question');
  await chat.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(chat.getByText('Which response should the test choose?', { exact: true })).toBeVisible({ timeout: 30_000 });
  await chat.getByRole('button', { name: /First response/ }).click();
  const resumed = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/ai/chat');
  await chat.getByRole('button', { name: 'Submit', exact: true }).click();
  expect((await resumed).ok()).toBe(true);
  await expect(chat.getByText('pong', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(chat.getByText('First response', { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(chat.getByText('pong', { exact: true })).toBeVisible();
});

test('persisted approval cards use the session API and retain a real service refusal', async ({ browser, baseURL }) => {
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, 'files'));
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  await expect(chat.locator('textarea')).toBeEditable();
  const roster = JSON.parse((await browserGet(page, '/api/user/builtin-agents')).body) as { agents: { title: string; pageId: string | null }[] };
  const agentId = roster.agents.find(agent => agent.title === 'Imago')?.pageId;
  expect(agentId).toBeTruthy();
  // A canonical persisted result exercises reconstruction and the rich consumer.
  // The isolated runtime has no credential plane, so its real API must refuse.
  const accountId = 'approval-fixture-account';
  const requestDigest = 'a'.repeat(64);
  const toolCallId = 'approval-fixture-call';
  await factories.createChatMessage(agentId!, {
    role: 'assistant',
    content: JSON.stringify({ textParts: [], partsOrder: [{ index: 0, type: 'tool-http_request', toolCallId }], originalContent: '' }),
    toolCalls: JSON.stringify([{ toolCallId, toolName: 'http_request', input: { method: 'POST', url: 'https://example.com/fixture' }, state: 'output-available' }]),
    toolResults: JSON.stringify([{ toolCallId, toolName: 'http_request', state: 'output-available', output: { error: 'approval_required', approval: { accountId, requestDigest, stepUp: false, subject: { headline: 'Canonical fixture approval', origin: 'https://example.com', path: '/fixture' } } } }]),
  });
  await page.reload(); await hydrated(page);
  await chat.getByRole('button', { name: /Http Request/i }).click();
  await expect(chat.getByText('Canonical fixture approval', { exact: true })).toBeVisible();
  const refusal = page.waitForResponse(response => new URL(response.url()).pathname === '/api/agent-accounts/approvals' && response.request().method() === 'POST');
  await chat.getByRole('button', { name: 'Approve once', exact: true }).click();
  const response = await refusal;
  expect(response.request().postDataJSON()).toEqual({ accountId, requestDigest });
  expect(response.status()).toBe(503);
  expect(await response.json()).toEqual({ error: 'not_configured' });
  await expect(chat.getByText('This attempt was refused and approved nothing new.', { exact: true })).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Approve once', exact: true })).toBeEnabled();
});


test('task statuses and anchored workflows persist through retained configuration dialogs', async ({ browser, baseURL }) => {
  const list = await factories.createPage(user.homeDriveId, { type: 'TASK_LIST', title: 'Configured tasks' });
  await factories.createPage(user.homeDriveId, { type: 'AI_CHAT', title: 'Workflow proof agent' });
  const page = await open(browser, baseURL!, imagoPath(user.homeDriveId, `tasks/${list.id}`));
  await taskStrip(page).getByRole('button', { name: 'Statuses', exact: true }).click();
  const statuses = page.getByRole('dialog', { name: 'Manage Status Categories', exact: true });
  // The add form is open as the dialog opens; "Add status" only re-opens it after Cancel.
  await statuses.getByLabel('Status name', { exact: true }).fill('Review ready');
  const statusSaved = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/pages/${list.id}/tasks/statuses`);
  await statuses.getByRole('button', { name: 'Add Status', exact: true }).click();
  expect((await statusSaved).ok()).toBe(true);
  await expect(statuses.getByText('Review ready', { exact: true })).toBeVisible();
  await page.reload();
  await hydrated(page);
  await taskStrip(page).getByRole('button', { name: 'Statuses', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Manage Status Categories', exact: true }).getByText('Review ready', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await taskStrip(page).getByRole('button', { name: 'Workflows', exact: true }).click();
  await page.getByRole('dialog', { name: 'Scheduled workflows', exact: true }).getByRole('button', { name: 'New workflow', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Create Workflow', exact: true });
  await form.getByLabel('Name', { exact: true }).fill('Retained workflow proof');
  await form.getByRole('button', { name: 'Add step', exact: true }).click();
  await page.getByRole('menuitem', { name: 'AI step', exact: true }).click();
  await form.getByRole('combobox').filter({ hasText: 'Use workflow default' }).click();
  await page.getByRole('option', { name: 'Workflow proof agent', exact: true }).click();
  await form.getByPlaceholder('Write a daily summary report...').fill('Summarize the configured task list.');
  await form.getByLabel('Enabled', { exact: true }).click();
  await expect(form.getByLabel('Enabled', { exact: true })).toHaveAttribute('aria-checked', 'false');
  const workflowSaved = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/workflows');
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  expect((await workflowSaved).status()).toBe(201);
  await expect(page.getByRole('dialog', { name: 'Scheduled workflows', exact: true }).getByText('Retained workflow proof', { exact: true })).toBeVisible();
  await page.reload();
  await hydrated(page);
  await taskStrip(page).getByRole('button', { name: 'Workflows', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Scheduled workflows', exact: true }).getByText('Retained workflow proof', { exact: true })).toBeVisible();
});
