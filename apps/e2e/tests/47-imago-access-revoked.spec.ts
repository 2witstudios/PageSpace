import { test, expect, type Browser, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { agentWorkspaceNodes } from '@pagespace/db/schema/agent-workspace-nodes';
import { addDriveMember, createImagoConversation } from '../support/db';
import { deleteUsers, freshBrowser, hydrated, imagoPath, imagoUser, pathnameIs, signIn, watchSocket, type ImagoUser } from '../fixtures/imago.fixture';

/**
 * IMX-3.15: someone who loses access while Imago is open is told, and what they lost leaves the
 * screen. Two people, two browsers, the real API and the real realtime server: the owner takes
 * the access away through the product's own routes, and the member, who never reloads, is the one
 * watched. The page rooms matter here: a document joins its room only for this.
 */

test.setTimeout(120_000);

const LIVE = 20_000;
const contexts: BrowserContext[] = [];
let owner: ImagoUser;
let member: ImagoUser;
let driveId: string;
let plan: { id: string };

test.beforeEach(async () => {
  owner = await imagoUser('Revoking owner');
  member = await imagoUser('Revoked member');
  driveId = (await factories.createDrive(owner.id, { name: 'Launch' })).id;
  plan = await factories.createPage(driveId, { type: 'DOCUMENT', title: 'Plan', content: '<p>Ship it.</p>' });
});
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close()));
  await deleteUsers([owner.id, member.id]);
});

const browserFor = async (browser: Browser, baseURL: string): Promise<Page> => {
  const { context, page } = await freshBrowser(browser, baseURL);
  contexts.push(context);
  await page.setViewportSize({ width: 1450, height: 900 });
  return page;
};

/** The owner's browser, and the ways they take access away. */
const asOwner = async (browser: Browser, baseURL: string) => {
  const page = await browserFor(browser, baseURL);
  await signIn(page, owner, imagoPath(owner.homeDriveId, 'files'));
  const remove = async (path: string, body?: unknown) => {
    const status = await page.evaluate(async ({ path, body }) => {
      const { csrfToken } = await (await fetch('/api/auth/csrf')).json();
      const response = await fetch(path, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return response.status;
    }, { path, body });
    expect(status, `DELETE ${path}`).toBe(200);
  };
  return {
    removeMember: () => remove(`/api/drives/${driveId}/members/${member.id}`),
    trashDrive: () => remove(`/api/drives/${driveId}`),
    revokePage: (pageId: string) => remove(`/api/pages/${pageId}/permissions`, { userId: member.id }),
  };
};

/** The member's page, its realtime connection watched and breakable. */
const asMember = async (browser: Browser, baseURL: string, path: string, listeningTo: readonly string[]) => {
  const page = await browserFor(browser, baseURL);
  const socket = watchSocket(page);
  let down = false;
  const live: { client: WebSocketRoute; server: WebSocketRoute }[] = [];
  await page.routeWebSocket(/\/socket\.io\//, (client) => {
    if (down) return void client.close();
    live.push({ client, server: client.connectToServer() });
  });
  // Until it has a WebSocket the client holds a request open, which would still deliver what
  // happens after the connection is cut: cutting it has to end that request as well.
  const polls = new Set<() => void>();
  await page.route('**/socket.io/**', async (route) => {
    if (down) return route.abort();
    if (route.request().method() !== 'GET') return route.fallback();
    let end = () => {};
    const ended = new Promise<null>((resolve) => { end = () => resolve(null); });
    polls.add(end);
    const response = await Promise.race([route.fetch({ timeout: 0 }).catch(() => null), ended]);
    polls.delete(end);
    await (response === null || down ? route.abort() : route.fulfill({ response })).catch(() => {});
  });
  await signIn(page, member, path);
  await hydrated(page);
  await page.evaluate(() => { document.documentElement.dataset.proof = 'kept'; });
  for (const pageId of listeningTo) await socket.asked('join_activity_page', pageId);
  // realtime answers a join with nothing to wait on: give its access check time to finish.
  await page.waitForTimeout(1_000);
  return {
    page,
    neverReloaded: async () => expect(await page.evaluate(() => document.documentElement.dataset.proof)).toBe('kept'),
    disconnect: async () => {
      down = true;
      for (const end of polls) end();
      for (const { client, server } of live.splice(0)) {
        await server.close();
        await client.close();
      }
      await page.waitForTimeout(1_000);
    },
    reconnect: () => { down = false; },
  };
};

const says = (page: Page, text: string) => expect(page.getByText(text, { exact: true })).toBeVisible({ timeout: LIVE });
const editor = (page: Page) => page.locator('.tiptap[contenteditable="true"]').first();
const planPath = () => imagoPath(driveId, `files/${plan.id}`);

test('removed from the open drive: told, moved out, and the unsaved text can be copied', async ({ browser, baseURL }) => {
  await addDriveMember(driveId, member.id);
  await factories.createPagePermission(plan.id, member.id, { canEdit: true });
  const host = await asOwner(browser, baseURL!);
  const watched = await asMember(browser, baseURL!, planPath(), [plan.id]);
  const { page } = watched;
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  // The save never reaches the server, so this text exists only in this browser.
  await page.route(`**/api/pages/${plan.id}`, (route) => (route.request().method() === 'PATCH' ? route.abort() : route.fallback()));
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' On Friday.');
  await expect(editor(page)).toContainText('Ship it. On Friday.');

  await host.removeMember();

  await says(page, 'You no longer have access to “Launch”');
  await says(page, 'Your last changes to “Plan” weren’t saved');
  await page.waitForURL((url) => !url.pathname.includes(driveId), { timeout: LIVE });
  await expect(page.getByText('Ship it. On Friday.')).toHaveCount(0);
  // It outlasts the ordinary messages, which go after four seconds.
  await page.waitForTimeout(6_000);
  await page.getByRole('button', { name: 'Copy text', exact: true }).click();
  await says(page, 'Text copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Ship it. On Friday.');
  await watched.neverReloaded();
});

test('the open drive moved to the trash: told it is gone, and moved out', async ({ browser, baseURL }) => {
  await addDriveMember(driveId, member.id);
  const host = await asOwner(browser, baseURL!);
  const watched = await asMember(browser, baseURL!, planPath(), [plan.id]);
  const { page } = watched;

  await host.trashDrive();

  await says(page, '“Launch” is no longer available');
  await page.waitForURL((url) => !url.pathname.includes(driveId), { timeout: LIVE });
  await expect(page.getByText('Ship it.')).toHaveCount(0);
  await watched.neverReloaded();
});

test('losing one open document: told, returned to the list, which no longer names it', async ({ browser, baseURL }) => {
  const notes = await factories.createPage(driveId, { type: 'DOCUMENT', title: 'Notes', content: '<p>Kept.</p>' });
  for (const { id } of [plan, notes]) await factories.createPagePermission(id, member.id);
  const host = await asOwner(browser, baseURL!);
  const watched = await asMember(browser, baseURL!, planPath(), [plan.id]);
  const { page } = watched;
  const list = page.locator('[data-slot="list"]');
  const recents = list.getByRole('group', { name: 'Recents', exact: true });
  const pages = list.getByRole('group', { name: 'Pages', exact: true });
  await expect(pages.getByText('Plan', { exact: true })).toBeVisible();
  await expect(recents.getByText('Plan', { exact: true })).toBeVisible();

  await host.revokePage(plan.id);

  await says(page, 'You no longer have access to “Plan”');
  await page.waitForURL(pathnameIs(imagoPath(driveId, 'files')), { timeout: LIVE });
  await expect(pages.getByText('Notes', { exact: true })).toBeVisible();
  await expect(pages.getByText('Plan', { exact: true })).toHaveCount(0);
  await expect(recents.getByText('Plan', { exact: true })).toHaveCount(0);
  await expect(list.getByText('Plan', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Ship it.')).toHaveCount(0);
  await watched.neverReloaded();
});

test('losing a page open in a background tab: told, and the open page stays', async ({ browser, baseURL }) => {
  const notes = await factories.createPage(driveId, { type: 'DOCUMENT', title: 'Notes', content: '<p>Kept.</p>' });
  for (const { id } of [plan, notes]) await factories.createPagePermission(id, member.id);
  const host = await asOwner(browser, baseURL!);
  const watched = await asMember(browser, baseURL!, imagoPath(driveId, `files/${notes.id}`), [notes.id]);
  const { page } = watched;
  await page.locator('[data-slot="list"]').getByText('Plan', { exact: true }).click({ modifiers: ['ControlOrMeta'] });
  const tabs = page.locator('[data-tab-path]');
  await expect(tabs.filter({ hasText: 'Plan' })).toHaveCount(1);
  const before = await tabs.count();
  await page.waitForTimeout(1_000);

  await host.revokePage(plan.id);

  await says(page, 'You no longer have access to “Plan”');
  // Closed, not left behind under another name.
  await expect(tabs).toHaveCount(before - 1);
  await expect(tabs.filter({ hasText: 'Plan' })).toHaveCount(0);
  await expect(page.getByText('Kept.')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/files/${notes.id}`));
  await watched.neverReloaded();
});

test('losing a page open in a Console pane: told, and the pane lets go of it', async ({ browser, baseURL }) => {
  await factories.createPagePermission(plan.id, member.id);
  const host = await asOwner(browser, baseURL!);
  const watched = await asMember(browser, baseURL!, imagoPath(member.homeDriveId, 'files'), []);
  const { page } = watched;
  // A session of the member's own whose one pane shows the owner's page.
  const { conversationId } = await createImagoConversation(member.id);
  const workspaceId = await page.evaluate(async ({ driveId, conversationId }) => {
    const { csrfToken } = await (await fetch('/api/auth/csrf')).json();
    const response = await fetch('/api/agent-workspaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ firstThing: 'claim', name: 'Pane', driveId, conversationId, envId: null }),
    });
    return ((await response.json()) as { session: { workspaceId: string } }).session.workspaceId;
  }, { driveId: member.homeDriveId, conversationId });
  await db.update(agentWorkspaceNodes).set({ targetKind: 'page', targetId: plan.id })
    .where(and(eq(agentWorkspaceNodes.rootId, workspaceId), eq(agentWorkspaceNodes.targetId, conversationId)));
  await page.goto(`${imagoPath(member.homeDriveId, 'agents')}?workspace=${workspaceId}`);
  const panes = page.getByTestId('session-panes');
  await expect(panes.getByText('Ship it.')).toBeVisible({ timeout: LIVE });
  await page.waitForTimeout(1_000);

  await host.revokePage(plan.id);

  await says(page, 'You no longer have access to “Launch”');
  await expect(panes.getByText('Ship it.')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`workspace=${workspaceId}`));
});

test('access lost while disconnected is found on reconnecting', async ({ browser, baseURL }) => {
  await addDriveMember(driveId, member.id);
  await factories.createPagePermission(plan.id, member.id);
  const host = await asOwner(browser, baseURL!);
  const watched = await asMember(browser, baseURL!, planPath(), [plan.id]);
  const { page } = watched;
  await watched.disconnect();
  await host.removeMember();
  // No event can reach it, so the page is still up.
  await page.waitForTimeout(3_000);
  await expect(page.getByText('Ship it.')).toBeVisible();

  watched.reconnect();

  await expect(page.getByText('You no longer have access to “Launch”', { exact: true })).toBeVisible({ timeout: 60_000 });
  await page.waitForURL((url) => !url.pathname.includes(driveId), { timeout: LIVE });
  await expect(page.getByText('Ship it.')).toHaveCount(0);
  await watched.neverReloaded();
});

test('access lost while disconnected is found by the next refused save', async ({ browser, baseURL }) => {
  await addDriveMember(driveId, member.id);
  await factories.createPagePermission(plan.id, member.id, { canEdit: true });
  const host = await asOwner(browser, baseURL!);
  const watched = await asMember(browser, baseURL!, planPath(), [plan.id]);
  const { page } = watched;
  await expect(editor(page)).toBeVisible();
  await watched.disconnect();
  await host.removeMember();

  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' On Friday.');

  await says(page, 'You no longer have access to “Launch”');
  await says(page, 'Your last changes to “Plan” weren’t saved');
  await expect(page.getByText('Failed to save document')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Copy text', exact: true })).toBeVisible();
  await watched.neverReloaded();
});
