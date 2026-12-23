import { test, expect, type Page } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { orgSubscriptions, organizations } from '@pagespace/db/schema/organizations';
import { notifications } from '@pagespace/db/schema/notifications';
import { createSignedBroadcastHeaders } from '@pagespace/lib/auth/broadcast-auth';
import { deleteUsers, hydrated, imagoPath, imagoUser, pathnameIs, signIn, imagoAccountPath, imagoOrgPath, type ImagoUser } from '../fixtures/imago.fixture';
import { orgName, seedOrg } from '../fixtures/org.fixture';

/**
 * Notifications in Imago (IMX-3.41): every notice the badge counts is listed, can be cleared and
 * opens its own screen, from the bell and a pop-up card on the web and from a push tap on a phone. And the iOS app
 * offers no organization payment (IMX-3.40).
 */

test.use({ storageState: { cookies: [], origins: [] } });
test.setTimeout(120_000);

const userIds: string[] = [];
const orgIds: string[] = [];
test.afterEach(async () => {
  for (const orgId of orgIds.splice(0)) {
    await db.delete(orgSubscriptions).where(eq(orgSubscriptions.orgId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  }
  await deleteUsers(userIds.splice(0));
});

const person = async (name: string): Promise<ImagoUser> => {
  const user = await imagoUser(name);
  userIds.push(user.id);
  return user;
};

type Row = Pick<typeof notifications.$inferInsert, 'type' | 'title'> & Partial<typeof notifications.$inferInsert>;

const notify = (userId: string, rows: readonly Row[]) =>
  db.insert(notifications).values(rows.map((row) => ({ message: `${row.title}: details`, ...row, userId }))).returning();

/** Tells the person's open browsers about a stored notification, as web does when it stores one. */
const announce = async (notification: typeof notifications.$inferSelect): Promise<void> => {
  const body = JSON.stringify({ channelId: `notifications:${notification.userId}`, event: 'notification:new', payload: notification });
  const sent = await fetch(`${process.env.INTERNAL_REALTIME_URL ?? 'http://127.0.0.1:3001'}/api/broadcast`, {
    method: 'POST', headers: createSignedBroadcastHeaders(body), body,
  });
  expect(sent.ok).toBe(true);
};

const unreadOf = (userId: string) => db.$count(notifications, and(eq(notifications.userId, userId), eq(notifications.isRead, false)));

const bell = (page: Page, unread: number) =>
  page.getByRole('button', { name: unread > 0 ? `Notifications, ${unread} unread` : 'Notifications', exact: true });
const popover = (page: Page) => page.getByRole('dialog', { name: 'Notifications' });
const row = (page: Page, type: string) => popover(page).locator(`[data-notification-type="${type}"]`);

/** Opens the bell's row of `type` from Home, as the web app's reader does. */
const openFromBell = async (page: Page, user: ImagoUser, type: string): Promise<void> => {
  await page.goto(imagoPath(user.homeDriveId));
  await hydrated(page);
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await row(page, type).getByRole('button').first().click();
};

/** What the native shell re-dispatches when a push is tapped. */
const tapPush = async (page: Page, user: ImagoUser, data: Record<string, unknown>): Promise<void> => {
  await page.goto(imagoPath(user.homeDriveId));
  await hydrated(page);
  await page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('push:action', { detail: { notification: { data: detail } } }));
  }, data);
};

/** The iOS app's shell: Capacitor derives its platform from the WebKit bridge handler. */
const asIosApp = (page: Page) => page.addInitScript(() => {
  Object.assign(window, {
    webkit: { messageHandlers: { bridge: { postMessage: () => undefined } } },
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', isPluginAvailable: () => false },
  });
});

test('every notice the badge counts is listed, can be dismissed, and Mark all as read clears it', async ({ page }) => {
  const user = await person('Badge Reader');
  await notify(user.id, [
    { type: 'WALLET_CAP_ALERT', title: 'Spending cap reached', driveId: user.homeDriveId, metadata: { walletId: 'w', consumerId: user.id, window: 'daily', threshold: 100 } },
    { type: 'AUTOMATION_SKIPPED', title: 'Automation skipped', driveId: user.homeDriveId, metadata: { walletId: null, reason: 'empty' } },
    { type: 'EMAIL_VERIFICATION_REQUIRED', title: 'Verify your email', metadata: { email: 'reader@example.com' } },
  ]);
  await signIn(page, user, imagoPath(user.homeDriveId));
  await hydrated(page);

  await bell(page, 3).click();
  await expect(popover(page).locator('[data-notification-type]')).toHaveCount(3);
  await row(page, 'EMAIL_VERIFICATION_REQUIRED').getByRole('button', { name: 'Dismiss notification' }).click();
  await expect(popover(page).locator('[data-notification-type]')).toHaveCount(2);
  await popover(page).getByRole('button', { name: 'Mark all as read' }).click();
  await expect(popover(page).locator('[data-unread="true"]')).toHaveCount(0);
  await popover(page).getByRole('button', { name: 'Close' }).click();
  await expect(bell(page, 0)).toBeVisible();

  await page.reload();
  await hydrated(page);
  await expect(bell(page, 0)).toBeVisible();
});

test('an agent message carries the agent badge and opens its conversation, not the latest one', async ({ page }) => {
  const user = await person('Message Reader');
  const helper = await factories.createUser({ name: 'Night Helper', accountType: 'agent' });
  userIds.push(helper.id);
  const agent = await factories.createPage(user.homeDriveId, { type: 'AI_CHAT', title: 'Launch Agent' });
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const about = await factories.createChatMessage(agent.id, { userId: user.id, role: 'assistant', content: 'The launch brief is ready.', createdAt: at(60) });
  await factories.createChatMessage(agent.id, { userId: user.id, role: 'assistant', content: 'Something newer and unrelated.', createdAt: at(1) });
  const metadata = { agentPageId: agent.id, driveId: user.homeDriveId, conversationId: about.conversationId, messageId: about.id };
  await notify(user.id, [{ type: 'AGENT_MESSAGE', title: 'Brief ready', triggeredByUserId: helper.id, metadata }]);
  await signIn(page, user, imagoPath(user.homeDriveId));
  await hydrated(page);

  await bell(page, 1).click();
  await expect(row(page, 'AGENT_MESSAGE').getByText('Agent', { exact: true })).toBeVisible();
  await row(page, 'AGENT_MESSAGE').getByRole('button').first().click();
  await expect(page.getByText('The launch brief is ready.')).toBeVisible();
  await expect(page.getByText('Something newer and unrelated.')).toHaveCount(0);

  await tapPush(page, user, { type: 'AGENT_MESSAGE', ...metadata });
  await expect(page.getByText('The launch brief is ready.')).toBeVisible();
  await expect(page.getByText('Something newer and unrelated.')).toHaveCount(0);
});

test('wallet, automation, email, page, connection and terms notices open their own screens from the bell and from a push', async ({ page }) => {
  const user = await person('Screen Opener');
  const drive = user.homeDriveId;
  const shared = await factories.createPage(drive, { type: 'DOCUMENT', title: 'Shared plan' });
  const notices: readonly { row: Row; opens: string }[] = [
    { row: { type: 'WALLET_CAP_ALERT', title: 'Spending cap reached', driveId: drive, metadata: { walletId: 'w' } }, opens: imagoPath(drive, 'settings/wallet') },
    { row: { type: 'WALLET_DEBT', title: 'Your wallet is in debt', metadata: { walletId: 'w' } }, opens: imagoAccountPath('wallets') },
    { row: { type: 'AUTOMATION_SKIPPED', title: 'Automation skipped', driveId: drive, metadata: { reason: 'empty' } }, opens: imagoPath(drive, 'workflows/view') },
    { row: { type: 'EMAIL_VERIFICATION_REQUIRED', title: 'Verify your email', metadata: { email: 'reader@example.com' } }, opens: imagoAccountPath('account') },
    { row: { type: 'PAGE_SHARED', title: 'A page was shared', driveId: drive, pageId: shared.id }, opens: imagoPath(drive, `files/${shared.id}`) },
    { row: { type: 'CONNECTION_REQUEST', title: 'New connection request', metadata: { connectionId: 'c' } }, opens: imagoAccountPath('connections') },
    { row: { type: 'TOS_PRIVACY_UPDATED', title: 'Our terms changed', metadata: { documentUrl: '/terms' } }, opens: '/terms' },
  ];
  await notify(user.id, notices.map((notice) => notice.row));
  // The marketing site serves the legal documents; it is not part of this run.
  await page.route('**/terms', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Terms</h1>' }));
  await signIn(page, user, imagoPath(drive));

  for (const [index, { row: { type, driveId, pageId, metadata }, opens }] of notices.entries()) {
    await openFromBell(page, user, type);
    await page.waitForURL(pathnameIs(opens));
    // Opening it marked it read, leaving Imago for the terms included.
    await expect.poll(() => unreadOf(user.id)).toBe(notices.length - index - 1);
    await tapPush(page, user, { type, ...(driveId ? { driveId } : {}), ...(pageId ? { pageId } : {}), ...(metadata as Record<string, unknown>) });
    await page.waitForURL(pathnameIs(opens));
  }
});

test('a pop-up card opens the same screen as the bell and marks the notice read', async ({ page }) => {
  const user = await person('Card Reader');
  await signIn(page, user, imagoPath(user.homeDriveId));
  await hydrated(page);
  const [alert] = await notify(user.id, [
    { type: 'WALLET_CAP_ALERT', title: 'Spending cap reached', driveId: user.homeDriveId, metadata: { walletId: 'w', consumerId: user.id, window: 'daily', threshold: 100 } },
  ]);
  const card = page.getByTestId('notification-toast');
  // Cards wait for the socket and the saved setting; announcing again only updates the one card.
  await expect(async () => {
    await announce(alert);
    await expect(card).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  await expect(bell(page, 1)).toBeVisible();
  await card.getByTestId('notification-toast-select').click();
  await page.waitForURL(pathnameIs(imagoPath(user.homeDriveId, 'settings/wallet')));
  await expect(bell(page, 0)).toBeVisible();
  await expect(card).toHaveCount(0);
});

test('a connection request that cannot be accepted says so and stays', async ({ page }) => {
  const user = await person('Request Reader');
  await notify(user.id, [{ type: 'CONNECTION_REQUEST', title: 'New connection request', metadata: { connectionId: 'gone', senderId: 'gone', requesterName: 'Someone' } }]);
  await signIn(page, user, imagoPath(user.homeDriveId));
  await hydrated(page);
  await bell(page, 1).click();
  await row(page, 'CONNECTION_REQUEST').getByRole('button', { name: 'Accept' }).click();
  await expect(page.getByText('Failed to accept connection request. Please try again.')).toBeVisible();
  await expect(row(page, 'CONNECTION_REQUEST').getByRole('button', { name: 'Accept' })).toBeVisible();
});

test('an unpaid organization offers payment on the web and none in the iOS app', async ({ page }) => {
  const user = await person('Org Owner');
  const org = await seedOrg({ name: orgName(), ownerId: user.id, billing: 'canceled' });
  orgIds.push(org.orgId);
  const settings = imagoOrgPath(org.orgId, 'settings');
  await signIn(page, user, imagoPath(user.homeDriveId));

  await page.goto(settings);
  await expect(page.getByText(`${org.name} is unpaid and read-only`)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reactivate' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Billing portal' })).toBeVisible();

  await asIosApp(page);
  await page.goto(settings);
  await expect(page.getByText(`${org.name} is unpaid and read-only`)).toBeVisible();
  await expect(page.getByText('Organization billing isn’t managed in this app.').or(page.getByText("Organization billing isn't managed in this app."))).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reactivate' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Billing portal' })).toHaveCount(0);

  // A terms notice opens the bare document in a sheet: the marketing site's navigation has Pricing.
  const sheet = page.context().waitForEvent('page');
  await tapPush(page, user, { type: 'TOS_PRIVACY_UPDATED', documentUrl: '/terms' });
  expect(new URL((await sheet).url()).search).toBe('?embed=1');
  expect(new URL(page.url()).pathname).toBe(imagoPath(user.homeDriveId));
});
