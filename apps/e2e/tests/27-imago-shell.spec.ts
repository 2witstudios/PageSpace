import { devices, type Locator, type Page } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { db } from '@pagespace/db/db';
import { favorites } from '@pagespace/db/schema/core';
import { taskItems } from '@pagespace/db/schema/tasks';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { buildDesktopCss } from '../../desktop/src/main/desktop-css';
import { desktopDoubleClickScript } from '../../desktop/src/main/desktop-double-click';
import { test, expect } from '../fixtures/auth.fixture';
import {
  addressIs,
  deleteUsers,
  emailedMagicLink,
  hydrated,
  imagoAllDrivesPath,
  imagoHomePath,
  imagoPath,
  imagoUser,
  pathnameIs,
  shell,
} from '../fixtures/imago.fixture';
import { getSeedState } from '../fixtures/seed-state';
import { createGlobalConversation } from '../support/db';

/**
 * # The imago shell never remounts (IMG-3.5)
 *
 * It runs on one origin, as production does: the e2e proxy (support/e2e-proxy.ts) puts web and
 * realtime behind it. Imago redirects a signed-out visit to /auth/signin?next=/d/…, and
 * sign-in returns to that path on the same origin.
 *
 * web runs as a PRODUCTION build, as it ships: the production CSP has no 'unsafe-eval'.
 * (`next dev` hydrates too, since its CSP adds 'unsafe-eval' in development only; spec 26 proves
 * that.)
 *
 * ## Requires
 *
 *  - The CI e2e topology (.github/workflows/ci.yml, job `e2e`): realtime, web started with
 *    WEB_APP_URL set to the proxy's origin, and the proxy on E2E_BASE_URL.
 *
 * ## Proof technique
 *
 * A remount replaces DOM nodes, so the spec writes a JS property (`__probe`) onto the live
 * rail and shell nodes and reads it back after navigating. Only the same node can still carry
 * it; a server-rendered replacement or a full document load cannot. A reload is the negative
 * control: it must drop the probe, or the check could not see a remount at all.
 */

type Probed = HTMLElement & { __probe?: string };

const rail = (page: Page) => page.getByRole('navigation', { name: 'Sections' });
const listPane = (page: Page) => page.locator('[data-slot="list"]');
const railLink = (page: Page, name: string) => rail(page).getByRole('link', { name, exact: true });
/** The head control that opens a closed left pane (SPEC v3.2): in the first visible head. */
const showSidebar = (scope: Locator) => scope.getByRole('button', { name: 'Show sidebar', exact: true });
const imagoColumn = (page: Page) => page.locator('[data-slot="chat"]');
const pageColumn = (page: Page) => page.locator('[data-slot="object"]');

/** Acting on the inert server-rendered markup would not reach React: wait for the shell to hydrate. */
const whenHydrated = async (page: Page, control: Locator): Promise<Locator> => {
  await hydrated(page);
  return control;
};

const tag = (locator: Locator, value: string) =>
  locator.evaluate((node, probe) => {
    (node as Probed).__probe = probe;
  }, value);

const probeOf = (locator: Locator) => locator.evaluate((node) => (node as Probed).__probe ?? null);

const widthOf = (locator: Locator) => locator.evaluate((node) => node.getBoundingClientRect().width);

const sheetGeometry = (slot: Locator) => slot.locator('.floating-sheet').evaluate((sheet) => {
  const pane = sheet.parentElement!.getBoundingClientRect();
  const bounds = sheet.getBoundingClientRect();
  const style = getComputedStyle(sheet);
  return {
    paneWidth: pane.width,
    gaps: [bounds.left - pane.left, bounds.top - pane.top, pane.right - bounds.right, window.innerHeight - bounds.bottom],
    radii: [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius],
    shadow: style.boxShadow,
    surface: style.backgroundColor,
  };
});

let homeDriveId: string;

test.beforeAll(async () => {
  // The auth fixture's user, given the Home drive every user gets at sign-in.
  ({ driveId: homeDriveId } = await provisionHomeDriveIfNeeded(getSeedState().userId));
});

test.describe('signed in', () => {
  test('the front door lands in Chat with All drives selected', async ({ page }) => {
    await page.goto(imagoHomePath);

    await page.waitForURL(addressIs(imagoAllDrivesPath(homeDriveId)));
    await expect(shell(page)).toHaveAttribute('data-section', 'chat');
    // The chat's own list is its history of past chats (IMG-6.5).
    await expect(shell(page)).toHaveAttribute('data-list', 'list');
    await expect(listPane(page).getByRole('region', { name: 'Chat history' })).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Imago', exact: true })).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Imago', exact: true }).getByRole('button', { name: 'Showing all drives', exact: true })).toBeVisible();
    await expect(railLink(page, 'Chat')).toHaveAttribute('aria-current', 'page');
  });

  test('the rail and shell keep their DOM nodes across chat → files → settings → chat', async ({
    page,
  }) => {
    await page.goto(imagoPath(homeDriveId));
    await whenHydrated(page, railLink(page, 'Pages'));
    await tag(rail(page), 'rail');
    await tag(shell(page), 'shell');

    const stops = [
      { link: 'Pages', section: 'files', path: imagoPath(homeDriveId, 'files') },
      { link: 'Drive settings', section: 'settings', path: imagoPath(homeDriveId, 'settings') },
      { link: 'Chat', section: 'chat', path: imagoPath(homeDriveId) },
    ];
    for (const stop of stops) {
      await railLink(page, stop.link).click();
      await page.waitForURL(pathnameIs(stop.path));
      await expect(shell(page)).toHaveAttribute('data-section', stop.section);
      expect(await probeOf(rail(page)), `rail node after ${stop.link}`).toBe('rail');
      expect(await probeOf(shell(page)), `shell node after ${stop.link}`).toBe('shell');
    }

    // Negative control: a real remount (a document reload) must drop the probe.
    await page.reload();
    await expect(shell(page)).toHaveAttribute('data-section', 'chat');
    expect(await probeOf(rail(page))).toBeNull();
    expect(await probeOf(shell(page))).toBeNull();
  });

  test('every rail stop: the sidebar alone beside Imago, a pick opens the middle, × comes back to the sidebar', async ({
    page,
  }) => {
    // Drive settings and Tasks, the two stops that used to open their middle straight from the
    // rail, follow the one rule: the rail opens the sidebar alone and Imago fills the middle; a
    // row opens the object and Imago docks beside it; Close page returns to that same sidebar.
    const stops = [
      { link: 'Drive settings', section: 'settings', index: 'settings', row: 'General', object: 'settings/general' },
      { link: 'Tasks', section: 'tasks', index: 'tasks', row: 'Due today', object: 'tasks/view/today' },
    ];
    await page.goto(imagoPath(homeDriveId));
    await whenHydrated(page, railLink(page, 'Pages'));
    for (const stop of stops) {
      await railLink(page, stop.link).click();
      await page.waitForURL(pathnameIs(imagoPath(homeDriveId, stop.index)));
      await expect(shell(page)).toHaveAttribute('data-section', stop.section);
      await expect(shell(page)).toHaveAttribute('data-imago', 'ground');
      await expect(shell(page)).not.toHaveAttribute('data-object', /.+/);

      await listPane(page).getByRole('link', { name: stop.row }).first().click();
      await page.waitForURL(pathnameIs(imagoPath(homeDriveId, stop.object)));
      await expect(shell(page)).toHaveAttribute('data-imago', 'docked');

      await pageColumn(page).getByRole('link', { name: 'Close page', exact: true }).click();
      await page.waitForURL(pathnameIs(imagoPath(homeDriveId, stop.index)));
      await expect(shell(page)).toHaveAttribute('data-section', stop.section);
      await expect(shell(page)).toHaveAttribute('data-imago', 'ground');
    }
  });

  test('Close sidebar on the files list hides it in place; Show sidebar in the Imago head brings it back', async ({
    page,
  }) => {
    const path = imagoPath(homeDriveId, 'files');
    await page.goto(path);
    await expect(shell(page)).toHaveAttribute('data-list', 'list');
    expect(await widthOf(listPane(page))).toBeGreaterThan(0);
    await expect(listPane(page)).not.toHaveAttribute('inert');

    const close = await whenHydrated(page, listPane(page).getByRole('button', { name: 'Close sidebar', exact: true }));
    await close.click();

    // v3: the stage-2 list collapses in place rather than leaving the section.
    expect(new URL(page.url()).pathname).toBe(path);
    await expect(shell(page)).toHaveAttribute('data-section', 'files');
    await expect(shell(page)).toHaveAttribute('data-list', 'closed');
    await expect.poll(() => widthOf(listPane(page))).toBe(0);
    await expect(listPane(page)).toHaveAttribute('inert', '');

    // No page is open, so Imago's head is the first visible one.
    await showSidebar(imagoColumn(page)).click();
    await expect(shell(page)).toHaveAttribute('data-list', 'list');
    await expect.poll(() => widthOf(listPane(page))).toBeGreaterThan(0);
    await expect(listPane(page)).not.toHaveAttribute('inert');
  });

  test('Close sidebar on the chat history hides it to width 0 and inert; Show sidebar brings it back', async ({
    page,
  }) => {
    const path = imagoPath(homeDriveId);
    await page.goto(path);
    await expect(shell(page)).toHaveAttribute('data-list', 'list');
    expect(await widthOf(listPane(page))).toBeGreaterThan(0);

    const hide = await whenHydrated(page, listPane(page).getByRole('button', { name: 'Close sidebar', exact: true }));
    await hide.click();

    // View state, not a route: there is nowhere to step back to from the chat.
    expect(new URL(page.url()).pathname).toBe(path);
    await expect(shell(page)).toHaveAttribute('data-list', 'closed');
    await expect(shell(page)).toHaveAttribute('data-list-hidden', 'true');
    await expect.poll(() => widthOf(listPane(page))).toBe(0);
    await expect(listPane(page)).toHaveAttribute('inert', '');
    await expect(listPane(page)).toHaveAttribute('aria-hidden', 'true');

    await showSidebar(imagoColumn(page)).click();
    await expect(shell(page)).toHaveAttribute('data-list', 'list');
    await expect.poll(() => widthOf(listPane(page))).toBeGreaterThan(0);
    await expect(listPane(page)).not.toHaveAttribute('inert');
  });

  test('Close sidebar on the files tree beside an open page hides it to width 0 and inert', async ({
    page,
  }) => {
    const filePage = await factories.createPage(homeDriveId, { title: 'Shell spec page' });
    const path = imagoPath(homeDriveId, `files/${filePage.id}`);
    await page.goto(path);
    await expect(shell(page)).toHaveAttribute('data-list', 'tree');
    expect(await widthOf(listPane(page))).toBeGreaterThan(0);

    const hide = await whenHydrated(page, listPane(page).getByRole('button', { name: 'Close sidebar', exact: true }));
    await hide.click();

    // View state, not a route: the address and the open object stay.
    expect(new URL(page.url()).pathname).toBe(path);
    await expect(shell(page)).toHaveAttribute('data-list', 'closed');
    await expect(shell(page)).toHaveAttribute('data-list-hidden', 'true');
    await expect.poll(() => widthOf(listPane(page))).toBe(0);
    await expect(listPane(page)).toHaveAttribute('inert', '');
    // A page is open, so Show sidebar leads the page head, not Imago's.
    await expect(showSidebar(pageColumn(page))).toBeVisible();
    await expect(showSidebar(imagoColumn(page))).toHaveCount(0);
  });

  test('Close Page reveals the ground while preserving the docked fold in this tab', async ({ page }) => {
    const file = await factories.createPage(homeDriveId, { title: 'Keep the current object' });
    const filePath = imagoPath(homeDriveId, `files/${file.id}`);
    const files = imagoPath(homeDriveId, 'files');
    await page.goto(filePath);
    await hydrated(page);
    await imagoColumn(page).getByRole('button', { name: 'Collapse Imago' }).click();
    await expect(shell(page)).toHaveAttribute('data-imago', 'collapsed');
    const close = pageColumn(page).getByRole('link', { name: 'Close page' });
    await Promise.all([
      page.context().waitForEvent('page').then(async (tab) => {
        await tab.waitForURL(pathnameIs(files));
        await tab.close();
      }),
      close.click({ modifiers: ['ControlOrMeta'] }),
    ]);
    await expect(page).toHaveURL(pathnameIs(filePath));
    await expect(shell(page)).toHaveAttribute('data-imago', 'collapsed');

    await close.click();
    await page.waitForURL(pathnameIs(files));
    await expect(shell(page)).toHaveAttribute('data-imago', 'ground');
    await page.goBack();
    await page.waitForURL(pathnameIs(filePath));
    await expect(shell(page)).toHaveAttribute('data-imago', 'collapsed');
  });

  test('a pending Close Page cannot reopen Imago when another navigation wins', async ({ page }) => {
    const file = await factories.createPage(homeDriveId, { title: 'Pending close proof' });
    const files = imagoPath(homeDriveId, 'files');
    await page.goto(files);
    await hydrated(page);
    await imagoColumn(page).getByRole('button', { name: 'Close Imago' }).click();
    await expect(shell(page)).toHaveAttribute('data-imago', 'none');
    await listPane(page).getByText(file.title, { exact: true }).click();
    await page.waitForURL(pathnameIs(imagoPath(homeDriveId, `files/${file.id}`)));

    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    const taggedClose = (url: URL) => url.pathname === files && url.searchParams.has('_imagoClose');
    await page.route(taggedClose, async route => {
      await held;
      await route.abort();
    });
    try {
      await Promise.all([
        page.waitForRequest(request => taggedClose(new URL(request.url()))),
        pageColumn(page).getByRole('link', { name: 'Close page' }).click(),
      ]);
      await expect(pageColumn(page).getByRole('link', { name: 'Close page' })).toBeVisible();
      // Ordinary route selections, the last with the same destination as the abandoned close. The
      // open page's own section only shows or hides its list, so the way there is by another one.
      await railLink(page, 'Tasks').click();
      await page.waitForURL(pathnameIs(imagoPath(homeDriveId, 'tasks')));
      await railLink(page, 'Pages').click();
      await page.waitForURL(url => pathnameIs(files)(url) && !url.searchParams.has('_imagoClose'));
      await expect(shell(page)).toHaveAttribute('data-imago', 'none');
    } finally {
      release();
    }
  });

  test('All drives survives closing a cross-drive page and going Back', async ({ page }) => {
    const { userId } = getSeedState();
    const drive = await factories.createDrive(userId, { name: 'Other workspace' });
    const document = await factories.createPage(drive.id, {
      type: 'DOCUMENT',
      title: 'Cross-drive pane proof',
      content: '<p>Read in its owning drive.</p>',
      isPrivate: true,
    });
    await db.insert(favorites).values({ userId, pageId: document.id });
    const files = imagoAllDrivesPath(homeDriveId, 'files');
    const open = imagoAllDrivesPath(drive.id, `files/${document.id}`);
    await page.goto(imagoPath(homeDriveId, 'files'));
    await hydrated(page);
    const sidebar = listPane(page);
    await sidebar.getByRole('button', { name: 'Showing Home' }).click();
    await page.waitForURL(addressIs(files));
    await sidebar.getByRole('link', { name: /Cross-drive pane proof/ }).click();
    await page.waitForURL(addressIs(open));
    await expect(pageColumn(page).getByText('Read in its owning drive.')).toBeVisible();
    await expect(sidebar.getByRole('button', { name: 'Showing all drives' })).toBeVisible();
    await pageColumn(page).getByRole('link', { name: 'Close page' }).click();
    await page.waitForURL(addressIs(files));
    await expect(shell(page)).toHaveAttribute('data-imago', 'ground');
    await expect(sidebar.getByRole('button', { name: 'Showing all drives' })).toBeVisible();
    await page.goBack();
    await page.waitForURL(addressIs(open));
    await expect(shell(page)).toHaveAttribute('data-imago', 'docked');
    await expect(sidebar.getByRole('button', { name: 'Showing all drives' })).toBeVisible();
    await expect(pageColumn(page).getByText('Read in its owning drive.')).toBeVisible();
  });

  test('the missing-drive recovery link stays clickable on both tablet tiers', async ({ page }) => {
    for (const width of [800, 1100]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(imagoPath('nonexistent-test-drive', 'files'));
      await hydrated(page);
      await expect(page.getByRole('heading', { name: 'Drive not found' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Dismiss Imago overlay' })).toHaveCount(0);
      await page.getByRole('link', { name: 'Go to your Home drive' }).click();
      await page.waitForURL(pathnameIs(imagoPath(homeDriveId)));
    }
  });

  test('focus survives a disappearing resize seam and keyboard dismissal of Imago and the sidebar', async ({ page }) => {
    const file = await factories.createPage(homeDriveId, { title: 'Focus handoffs' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(imagoPath(homeDriveId, `files/${file.id}`));
    await hydrated(page);
    await page.getByRole('separator', { name: 'Resize Imago' }).focus();
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect(shell(page)).toHaveAttribute('data-imago', 'overlay');
    await expect(imagoColumn(page)).toBeFocused();
    const dismissChat = page.getByRole('button', { name: 'Dismiss Imago overlay' });
    await dismissChat.focus();
    await page.keyboard.press('Enter');
    await expect(pageColumn(page).getByRole('button', { name: 'Ask' })).toBeFocused();

    await page.setViewportSize({ width: 800, height: 900 });
    await expect(listPane(page)).toHaveAttribute('data-placement', 'inline');
    await listPane(page).getByRole('button', { name: 'Close sidebar', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(showSidebar(pageColumn(page))).toBeFocused();
  });

  test('at a medium width the rail shows each section’s list beside the middle', async ({ page }, testInfo) => {
    const file = await factories.createPage(homeDriveId, { title: 'Medium width' });
    await page.setViewportSize({ width: 694, height: 985 });
    await page.goto(imagoPath(homeDriveId, `files/${file.id}`));
    await hydrated(page);
    const sections = rail(page);
    const list = listPane(page);
    // The list pushes the middle: it ends where the middle starts.
    const pushes = async (middle: Locator) => {
      await expect(list).toHaveAttribute('data-placement', 'inline');
      await expect.poll(async () => {
        const [left, right] = await Promise.all([list.boundingBox(), middle.boundingBox()]);
        return left === null || right === null || left.width < 200 ? null : Math.round(right.x - left.x - left.width);
      }).toBe(0);
    };
    await pushes(page.locator('[data-slot="object"]'));
    await expect(shell(page)).toHaveAttribute('data-imago', 'collapsed');

    await sections.getByRole('link', { name: /^Tasks/ }).click();
    await page.waitForURL(addressIs(imagoPath(homeDriveId, 'tasks')));
    await pushes(page.locator('[data-slot="chat"]'));
    await sections.getByRole('link', { name: /^Pages/ }).click();
    await page.waitForURL(addressIs(imagoPath(homeDriveId, 'files')));
    await pushes(page.locator('[data-slot="chat"]'));
    // The page is in Recents too once its view is recorded.
    const row = list.locator(`a[href$="/files/${file.id}"]`).first();
    await expect(row).toBeVisible();
    await testInfo.attach('Pages from the rail at 694px', { body: await page.screenshot(), contentType: 'image/png' });

    await row.click();
    await page.waitForURL(addressIs(imagoPath(homeDriveId, `files/${file.id}`)));
    await pushes(page.locator('[data-slot="object"]'));
    await expect(shell(page)).toHaveAttribute('data-imago', 'collapsed');

    await pageColumn(page).getByRole('button', { name: 'Ask', exact: true }).click();
    await expect(shell(page)).toHaveAttribute('data-imago', 'overlay');
    await sections.getByRole('link', { name: /^Pages/ }).click();
    await expect(shell(page)).toHaveAttribute('data-imago', 'collapsed');
    await pushes(page.locator('[data-slot="object"]'));
    await sections.getByRole('link', { name: /^Pages/ }).click();
    await expect(list).toHaveAttribute('data-placement', 'hidden');
    await sections.getByRole('link', { name: /^Pages/ }).click();
    await pushes(page.locator('[data-slot="object"]'));
  });

  for (const width of [694, 1100]) {
    test(`one click in the sidebar opens a channel from under Imago at ${width}px`, async ({ page }, testInfo) => {
      const [first, second] = await Promise.all(['First', 'Second'].map((name) =>
        factories.createPage(homeDriveId, { title: `${name} ${width}`, type: 'CHANNEL' })));
      const row = (id: string) => listPane(page).locator(`a[href$="/messages/${id}"]`).first();
      const ask = pageColumn(page).getByRole('button', { name: 'Ask', exact: true });
      const uncovered = async (id: string) => {
        await page.waitForURL(addressIs(imagoPath(homeDriveId, `messages/${id}`)));
        await expect(shell(page)).toHaveAttribute('data-imago', 'collapsed');
        await expect.poll(() => widthOf(imagoColumn(page))).toBe(0);
      };
      await page.setViewportSize({ width, height: 985 });
      await page.goto(imagoPath(homeDriveId, 'messages'));
      await hydrated(page);
      await expect(shell(page)).toHaveAttribute('data-imago', 'ground');
      await row(first.id).click();
      await uncovered(first.id);
      await ask.click();
      await expect(shell(page)).toHaveAttribute('data-imago', 'overlay');
      // The scrim starts where the list ends, so the list stays in reach.
      await row(second.id).click();
      await uncovered(second.id);
      await testInfo.attach(`second channel at ${width}px`, { body: await page.screenshot(), contentType: 'image/png' });
      // The row of the channel already open changes no address, and still uncovers it.
      await ask.click();
      await expect(shell(page)).toHaveAttribute('data-imago', 'overlay');
      await row(second.id).click();
      await uncovered(second.id);

      // None of those folds was the viewer's choice, so a wide window docks Imago again.
      await page.setViewportSize({ width: 1440, height: 985 });
      await expect(shell(page)).toHaveAttribute('data-imago', 'docked');
    });
  }

  test('narrowing the window with a page open folds Imago, and widening docks it again', async ({ page }) => {
    const file = await factories.createPage(homeDriveId, { title: 'Narrowed' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(imagoPath(homeDriveId, `files/${file.id}`));
    await hydrated(page);
    await expect(shell(page)).toHaveAttribute('data-imago', 'docked');
    await page.setViewportSize({ width: 694, height: 900 });
    await expect(shell(page)).toHaveAttribute('data-imago', 'collapsed');
    await expect(listPane(page)).toHaveAttribute('data-placement', 'inline');
    await expect.poll(() => widthOf(pageColumn(page))).toBeGreaterThan(380);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(shell(page)).toHaveAttribute('data-imago', 'docked');
  });

  test('at a medium width Calendar, Console, Settings and a More tool arrive with their lists', async ({ page, context }) => {
    await page.setViewportSize({ width: 694, height: 985 });
    await page.goto(imagoPath(homeDriveId));
    await hydrated(page);
    const list = listPane(page);
    const arrives = async (path: string) => {
      await page.waitForURL(addressIs(imagoPath(homeDriveId, path)));
      await expect(list).toHaveAttribute('data-placement', 'inline');
      await expect.poll(() => widthOf(list)).toBeGreaterThanOrEqual(200);
    };
    const calendar = rail(page).getByRole('link', { name: /^Calendar/ });
    await calendar.click();
    await arrives('calendar/view');
    await expect(calendar).toHaveAttribute('aria-expanded', 'true');
    await pageColumn(page).getByRole('link', { name: 'Close page', exact: true }).click();
    await arrives('calendar');
    // With its screen closed the calendar's icon opens it again rather than hiding the list.
    await calendar.click();
    await arrives('calendar/view');
    await calendar.click();
    await expect(list).toHaveAttribute('data-placement', 'hidden');
    await expect(calendar).toHaveAttribute('aria-expanded', 'false');

    await railLink(page, 'Console').click();
    await arrives('agents');
    await railLink(page, 'Drive settings').click();
    await arrives('settings');
    await rail(page).getByLabel('More', { exact: true }).click();
    await rail(page).getByRole('menuitem', { name: 'Members', exact: true }).click();
    await arrives('members');

    await rail(page).getByRole('link', { name: /^Pages/ }).click();
    await arrives('files');
    const opened = context.waitForEvent('page');
    await rail(page).getByRole('link', { name: /^Pages/ }).click({ modifiers: ['ControlOrMeta'] });
    await (await opened).close();
    await expect(list).toHaveAttribute('data-placement', 'inline');
  });

  test('at a medium width another Console session is uncovered too', async ({ page }) => {
    await page.setViewportSize({ width: 694, height: 985 });
    await page.goto(imagoPath(homeDriveId, 'agents'));
    await hydrated(page);
    for (const name of ['Session one', 'Session two']) {
      const conversationId = await createGlobalConversation(getSeedState().userId);
      expect(await page.evaluate(async ({ driveId, conversationId, name }) => {
        const { csrfToken } = await (await fetch('/api/auth/csrf')).json();
        const response = await fetch('/api/agent-workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
          body: JSON.stringify({ firstThing: 'claim', name, driveId, conversationId, envId: null }),
        });
        return response.ok;
      }, { driveId: homeDriveId, conversationId, name })).toBe(true);
    }
    await page.reload();
    await hydrated(page);
    const session = (name: string) => listPane(page).getByText(name, { exact: true }).first();
    const opens = async (name: string) => {
      const before = new URL(page.url()).searchParams.get('workspace');
      await session(name).click();
      await expect.poll(() => new URL(page.url()).searchParams.get('workspace')).not.toBe(before);
      await expect(shell(page)).toHaveAttribute('data-imago', 'collapsed');
    };
    await opens('Session one');
    await pageColumn(page).getByRole('button', { name: 'Ask', exact: true }).click();
    await expect(shell(page)).toHaveAttribute('data-imago', 'overlay');
    await opens('Session two');
  });

  test('the Files filter survives a desktop to phone drawer round trip', async ({ page }) => {
    const file = await factories.createPage(homeDriveId, { title: 'Filter handoff' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(imagoPath(homeDriveId, `files/${file.id}`));
    await hydrated(page);
    const filter = listPane(page).getByRole('textbox', { name: 'Search pages' });
    await filter.fill('Filter handoff');
    await page.setViewportSize({ width: 390, height: 844 });
    await pageColumn(page).getByRole('button', { name: /^Open sidebar/ }).click();
    const drawer = page.getByRole('dialog', { name: 'Sidebar' });
    const drawerFilter = drawer.getByRole('textbox', { name: 'Search pages' });
    await expect(drawerFilter).toHaveValue('Filter handoff');
    await drawerFilter.fill('Edited from phone');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(filter).toHaveValue('Edited from phone');
  });

  test('a phone is served the phone frame, before anything runs on it', async ({ browser, page: signedIn }) => {
    // A phone never seen before: the server knows it by its user agent alone, with no remembered tier.
    const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = devices['iPhone 13'];
    const context = await browser.newContext({
      viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, storageState: await signedIn.context().storageState(),
    });
    const page = await context.newPage();
    try {
      const document = await page.goto(imagoPath(homeDriveId, 'files'));
      expect(await document?.text()).toContain('data-tier="phone"');
      await hydrated(page);
      await expect(shell(page)).toHaveAttribute('data-tier', 'phone');
    } finally {
      await context.close();
    }
  });

  test('a frame served for the wrong width shows nothing until the page runs', async ({ browser, page: signedIn }) => {
    const { cookies, origins } = await signedIn.context().storageState();
    // No remembered tier, and no scripts: what is on the screen is the server's guess and the stylesheet alone.
    const storageState = { cookies: cookies.filter(({ name }) => name !== 'imago-tier'), origins };
    const iphone = devices['iPhone 13'].userAgent;
    const desktop = devices['Desktop Chrome'].userAgent;
    const seen = async (userAgent: string, width: number) => {
      const context = await browser.newContext({ storageState, userAgent, viewport: { width, height: 800 }, javaScriptEnabled: false });
      try {
        const page = await context.newPage();
        await page.goto(imagoPath(homeDriveId, 'files'));
        return { tier: await shell(page).getAttribute('data-tier'), visible: await shell(page).locator('*:visible').count() };
      } finally {
        await context.close();
      }
    };
    expect(await seen(desktop, 390)).toEqual({ tier: 'desktop', visible: 0 });
    expect(await seen(iphone, 1280)).toEqual({ tier: 'phone', visible: 0 });
    // The right guess is on the screen, so the two above are not empty for some other reason.
    expect((await seen(iphone, 390)).visible).toBeGreaterThan(0);
    expect((await seen(desktop, 1280)).visible).toBeGreaterThan(0);
  });

  test('on a phone a sidebar tap moves the middle to that list, at its place, and Back undoes it', async ({ page }, testInfo) => {
    // Names of its own: a retry finds the first try's pages still there.
    const trip = `trip-${Date.now().toString(36)}`;
    const pages: string[] = [];
    for (let at = 0; at < 40; at += 1) pages.push((await factories.createPage(homeDriveId, { title: `Phone ${trip} ${String(at).padStart(2, '0')}`, position: 100 + at })).id);
    const channel = await factories.createPage(homeDriveId, { title: `channel-${trip}`, type: 'CHANNEL' });
    // Opening a page records the view, and Recent is asked for again.
    const recentHas = (id: string) => page.waitForResponse(async (response) =>
      new URL(response.url()).pathname === '/api/user/recents' && (await response.text().catch(() => '')).includes(id));
    await page.setViewportSize({ width: 390, height: 844 });
    const firstSeen = recentHas(pages[0]);
    await page.goto(imagoPath(homeDriveId, `files/${pages[0]}`));
    await hydrated(page);
    await firstSeen;
    const drawer = page.getByRole('dialog', { name: 'Sidebar' });
    const opener = page.locator('main, [role="main"]').getByRole('button', { name: /^Open sidebar/ });
    const go = async (section: RegExp) => {
      await opener.click();
      await drawer.getByRole('navigation').getByRole('link', { name: section }).click();
      await expect(drawer).toHaveCount(0);
      // Until it has slid away, Back only closes it: no one is that quick, but a test is.
      await expect(page.locator('[data-slot="phone-drawer"]')).toHaveCount(0);
    };
    const shot = async (name: string) => {
      // Past the sidebar's and the panes' slides.
      await page.waitForTimeout(600);
      await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
    };

    // One tap to the section's list, one to the channel; Back undoes the last tap.
    await go(/^Messages/);
    await page.waitForURL(pathnameIs(imagoPath(homeDriveId, 'messages')));
    const channelSeen = recentHas(channel.id);
    await listPane(page).getByRole('link', { name: new RegExp(`channel-${trip}`) }).first().click();
    await page.waitForURL(pathnameIs(imagoPath(homeDriveId, `messages/${channel.id}`)));
    await channelSeen;
    await page.goBack();
    await page.waitForURL(pathnameIs(imagoPath(homeDriveId, 'messages')));

    // The section's list is the screen, and focus is on its Open sidebar.
    await go(/^Pages/);
    await page.waitForURL(pathnameIs(imagoPath(homeDriveId, 'files')));
    await expect(listPane(page)).toHaveAttribute('data-placement', 'screen');
    await expect(listPane(page).getByRole('button', { name: /^Open sidebar/ })).toBeFocused();
    const body = listPane(page).locator('.scrollbar-thin').first();
    await expect(body.getByText(`Phone ${trip} 39`).first()).toBeAttached();
    await shot('390 Pages');
    await body.evaluate((node) => { node.scrollTop = 600; });
    await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBe(600);

    // Another section, then Back: the list is where it was left.
    await go(/^Messages/);
    await page.waitForURL(pathnameIs(imagoPath(homeDriveId, 'messages')));
    await page.goBack();
    await page.waitForURL(pathnameIs(imagoPath(homeDriveId, 'files')));
    await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBe(600);

    // Recent: a channel used before is two taps away, wherever the viewer is.
    await opener.click();
    const recent = drawer.getByRole('region', { name: 'Recent' });
    await expect(recent.getByRole('listitem')).not.toHaveCount(0);
    await shot('390 sidebar with Recent');
    await recent.getByRole('link', { name: new RegExp(`channel-${trip}`) }).first().click();
    await page.waitForURL(pathnameIs(imagoPath(homeDriveId, `messages/${channel.id}`)));

    // Chat opens the chat; its history button, a full-size target, opens the list of chats.
    await go(/^Chat$/);
    await expect(imagoColumn(page)).toHaveAttribute('data-placement', 'screen');
    await opener.click();
    const history = await drawer.getByRole('link', { name: 'Chat history' }).boundingBox();
    // To a hundredth: a layout measured in floats says 43.99998 for 44.
    expect(Math.round(Math.min(history?.width ?? 0, history?.height ?? 0) * 100) / 100).toBeGreaterThanOrEqual(44);
    await page.keyboard.press('Escape');
    await go(/^Chat history$/);
    await expect(listPane(page).getByRole('region', { name: 'Chat history' })).toBeVisible();
    await expect(imagoColumn(page)).toHaveAttribute('data-placement', 'hidden');
    await shot('390 Chat');

    // Full-screen Imago leaves with any row, the open page's own included.
    await page.goto(imagoPath(homeDriveId, `files/${pages[0]}`));
    await hydrated(page);
    await pageColumn(page).getByRole('button', { name: 'Ask', exact: true }).click();
    await expect(imagoColumn(page)).toHaveAttribute('data-placement', 'overlay');
    await opener.last().click();
    await drawer.getByRole('link', { name: new RegExp(`Phone ${trip} 00`) }).first().click();
    await expect(imagoColumn(page)).toHaveAttribute('data-placement', 'hidden');

    // The Console's own screen opens its sidebar too.
    await page.goto(imagoPath(homeDriveId, 'agents'));
    await hydrated(page);
    await opener.click();
    await expect(drawer).toBeVisible();
  });

  for (const width of [800, 1100, 1440]) {
    test(`at ${width}px the section you are in shows and hides its list, and its page stays open`, async ({ page }, testInfo) => {
      const file = await factories.createPage(homeDriveId, { title: 'Stays open' });
      await page.setViewportSize({ width, height: 900 });
      await page.goto(imagoPath(homeDriveId, `files/${file.id}`));
      await hydrated(page);
      if (await shell(page).getAttribute('data-imago') === 'overlay') await page.getByRole('button', { name: 'Dismiss Imago overlay' }).click();
      const files = rail(page).getByRole('link', { name: /^Pages/ });
      await files.click();
      await expect(listPane(page)).toHaveAttribute('data-placement', 'hidden');
      await expect(files).toHaveAttribute('aria-expanded', 'false');
      expect(new URL(page.url()).pathname).toBe(imagoPath(homeDriveId, `files/${file.id}`));
      await testInfo.attach(`${width} list hidden`, { body: await page.screenshot(), contentType: 'image/png' });
      // Another section still arrives with its list, and so does this one on the way back.
      await rail(page).getByRole('link', { name: /^Tasks/ }).click();
      await expect(listPane(page)).toHaveAttribute('data-placement', 'inline');
      await rail(page).getByRole('link', { name: /^Pages/ }).click();
      await page.waitForURL(pathnameIs(imagoPath(homeDriveId, 'files')));
      await expect(listPane(page)).toHaveAttribute('data-placement', 'inline');
      await testInfo.attach(`${width} Pages`, { body: await page.screenshot(), contentType: 'image/png' });
    });
  }

  test('the middle sheet runs flush at undocked edges and to the bottom', async ({ page }, testInfo) => {
    test.setTimeout(60_000);
    const file = await factories.createPage(homeDriveId, { title: 'Flush sheet geometry' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(imagoPath(homeDriveId, `files/${file.id}`));
    await hydrated(page);
    const object = pageColumn(page);
    await expect(object.getByRole('toolbar', { name: 'Formatting' })).toBeVisible({ timeout: 30_000 });
    const layout = (left: boolean, right: boolean) => ({
      gaps: [left ? 10 : 0, 10, right ? 10 : 0, 0],
      radii: [left ? '12px' : '0px', right ? '12px' : '0px', '0px', '0px'],
    });
    const geometryIs = (left: boolean, right: boolean) =>
      expect.poll(() => sheetGeometry(object)).toMatchObject(layout(left, right));

    await geometryIs(true, true);
    const light = await sheetGeometry(object);
    expect(light.shadow).not.toBe('none');
    expect(light.surface).toBe('oklch(0.982 0.003 235)');
    await testInfo.attach('light sheet with docked sidebars', {
      body: await page.screenshot(), contentType: 'image/png',
    });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(async () => (await sheetGeometry(object)).surface).toBe('oklch(0.19 0.004 235)');

    await listPane(page).getByRole('button', { name: 'Close sidebar', exact: true }).click();
    await geometryIs(false, true);
    await expect.poll(() => widthOf(listPane(page))).toBe(0);
    await imagoColumn(page).getByRole('button', { name: 'Collapse Imago', exact: true }).click();
    await geometryIs(false, false);
    await expect.poll(() => widthOf(imagoColumn(page))).toBe(0);
    await testInfo.attach('dark sheet with both sidebars collapsed', {
      body: await page.screenshot(), contentType: 'image/png',
    });
    await showSidebar(object).click();
    await geometryIs(true, false);
    await object.getByRole('button', { name: 'Ask', exact: true }).click();
    await geometryIs(true, true);
    await expect.poll(async () => (await sheetGeometry(object)).paneWidth).toBe(light.paneWidth);

    await page.setViewportSize({ width: 1100, height: 900 });
    await expect(imagoColumn(page)).toHaveAttribute('data-placement', 'overlay');
    await expect(imagoColumn(page).locator('.floating-sheet')).toHaveCount(0);
    await geometryIs(true, false);
    await page.setViewportSize({ width: 850, height: 900 });
    await expect(shell(page)).toHaveAttribute('data-imago', 'collapsed');
    await expect(listPane(page)).toHaveAttribute('data-placement', 'inline');
    await geometryIs(true, false);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(object.locator('.floating-sheet')).toHaveCount(0);
    await object.getByRole('button', { name: /^Open sidebar/ }).click();
    const drawer = page.getByRole('dialog', { name: 'Sidebar' });
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('.scrollbar-thin')).toHaveCSS('overflow-y', 'auto');
  });

  test('the left sidebar scrolls with the shared scrollbar treatment', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.goto(imagoPath(homeDriveId, 'files'));
    await hydrated(page);
    const scroller = listPane(page).locator('.scrollbar-thin');
    await expect(scroller).toHaveCSS('overflow-y', 'auto');
    const scrollbar = await scroller.evaluate((element) => {
      const rows = document.createElement('div');
      rows.style.flex = '0 0 1200px';
      rows.setAttribute('aria-hidden', 'true');
      element.append(rows);
      element.scrollTop = 100;
      const style = getComputedStyle(element);
      const thumb = getComputedStyle(element, '::-webkit-scrollbar-thumb');
      return {
        scrollTop: element.scrollTop,
        width: getComputedStyle(element, '::-webkit-scrollbar').width,
        radius: thumb.borderRadius,
        thumb: thumb.backgroundColor,
        track: getComputedStyle(element, '::-webkit-scrollbar-track').backgroundColor,
        standard: [style.scrollbarWidth, style.scrollbarColor],
      };
    });
    expect(scrollbar).toMatchObject({
      scrollTop: 100, width: '4px', radius: '2px', track: 'rgba(0, 0, 0, 0)', standard: ['auto', 'auto'],
    });
    expect(scrollbar.thumb).not.toBe('rgba(0, 0, 0, 0)');
  });

  test('Tasks, chat and retained scrollers share styling and respect forced colors', async ({ page }) => {
    test.setTimeout(120_000);
    const list = await factories.createPage(homeDriveId, { type: 'TASK_LIST', title: 'Task scrollbar', content: '' });
    const tasks = await Promise.all(Array.from({ length: 40 }, (_, index) =>
      factories.createPage(homeDriveId, {
        type: 'TASK_LIST', parentId: list.id, title: `Scrollbar task ${index + 1}`, position: index,
      }),
    ));
    const { userId } = getSeedState();
    await db.insert(taskItems).values(tasks.map(({ id }) => ({ pageId: id, userId })));
    const documentPage = await factories.createPage(homeDriveId, { title: 'Editor scrollbar', content: '<p>Document content</p>' });
    await page.setViewportSize({ width: 1440, height: 520 });
    await page.goto(imagoPath(homeDriveId, `tasks/${list.id}`));
    await hydrated(page);
    const object = pageColumn(page);
    const toolbar = object.getByRole('toolbar', { name: 'List controls' });
    const body = object.getByRole('list', { name: 'Task scrollbar tasks' })
      .locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " overflow-y-auto ")][1]');
    const controls = toolbar.locator('.overflow-x-auto');
    await expect(controls).toHaveCSS('overflow-x', 'auto', { timeout: 15_000 });
    await expect(body).toHaveCSS('overflow-y', 'auto');
    await expect(body.getByText('Scrollbar task 40', { exact: true })).toBeAttached();
    await expect.poll(() => body.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(50);
    expect(await body.evaluate((element) => {
      element.scrollTop = 50;
      return element.scrollTop;
    })).toBe(50);
    const scrollbar = (node: Locator) => node.evaluate((element) => {
      const style = getComputedStyle(element);
      const bar = getComputedStyle(element, '::-webkit-scrollbar');
      const thumb = getComputedStyle(element, '::-webkit-scrollbar-thumb');
      return {
        width: bar.width,
        height: bar.height,
        radius: thumb.borderRadius,
        thumb: thumb.backgroundColor,
        standard: [style.scrollbarWidth, style.scrollbarColor],
      };
    });
    const chatBody = imagoColumn(page).getByTestId('chat-messages-area').locator('..');
    await expect(chatBody).toHaveCSS('overflow-y', 'auto', { timeout: 15_000 });
    const expectDefaultScrollbar = async (scroller: Locator) => {
      const styled = await scrollbar(scroller);
      expect(styled).toMatchObject({ width: '10px', height: '10px', radius: '10px', standard: ['auto', 'auto'] });
      expect(styled.thumb).not.toBe('rgba(0, 0, 0, 0)');
    };
    await expectDefaultScrollbar(body);
    await expectDefaultScrollbar(chatBody);

    const native = { width: 'auto', height: 'auto', radius: '0px', standard: ['auto', 'auto'] };
    await page.emulateMedia({ forcedColors: 'active' });
    await expect.poll(() => scrollbar(body)).toMatchObject(native);
    const sidebar = listPane(page).locator('.scrollbar-thin');
    expect(await scrollbar(sidebar)).toMatchObject(native);

    await page.emulateMedia({ forcedColors: 'none' });
    await object.getByRole('radio', { name: 'Board', exact: true }).click();
    const board = object.getByRole('group', { name: 'Task scrollbar board' });
    await expect(board).toHaveCSS('overflow-x', 'auto', { timeout: 45_000 });
    expect(await scrollbar(board)).toMatchObject({
      width: '10px', height: '10px', radius: '10px', standard: ['auto', 'auto'],
    });
    expect(await board.evaluate((element) => {
      const spacer = document.createElement('div');
      spacer.style.minWidth = '1440px';
      element.append(spacer);
      element.scrollLeft = 50;
      return element.scrollLeft;
    })).toBe(50);

    await object.getByRole('radio', { name: 'Tree', exact: true }).click();
    await page.setViewportSize({ width: 320, height: 844 });
    await expect(shell(page)).toHaveAttribute('data-tier', 'phone');
    await expect(body).toHaveCSS('overflow-y', 'auto');
    await expect.poll(() => controls.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeGreaterThan(20);
    expect(await controls.evaluate((element) => {
      element.scrollLeft = 20;
      return element.scrollLeft;
    })).toBe(20);
    await expectDefaultScrollbar(controls);
    const phoneThumb = await body.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'color-mix(in oklch, var(--text-muted) 30%, transparent)';
      element.append(probe);
      const expected = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return [getComputedStyle(element, '::-webkit-scrollbar-thumb').backgroundColor, expected];
    });
    expect(phoneThumb[0]).toBe(phoneThumb[1]);
    expect(phoneThumb[0]).not.toBe('rgba(0, 0, 0, 0)');
    await page.emulateMedia({ forcedColors: 'active' });
    await expect.poll(() => scrollbar(controls)).toMatchObject(native);
    await page.emulateMedia({ forcedColors: 'none' });

    await page.setViewportSize({ width: 1440, height: 700 });
    await page.goto(imagoPath(homeDriveId, `files/${documentPage.id}`));
    await hydrated(page);
    const editor = object.locator('.middle-section-scroll');
    await expect(editor).toHaveCSS('overflow-y', 'auto', { timeout: 30_000 });
    expect(await scrollbar(editor)).toMatchObject({
      width: '6px', height: '6px', radius: '10px', thumb: 'rgba(0, 0, 0, 0)', standard: ['auto', 'auto'],
    });
    await editor.hover();
    await expect.poll(async () => (await scrollbar(editor)).thumb).not.toBe('rgba(0, 0, 0, 0)');
    await page.emulateMedia({ forcedColors: 'active' });
    await expect.poll(() => scrollbar(editor)).toMatchObject(native);
  });

  test('Imago styles the sandboxed Canvas preview and the retained Monaco slider', async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 720 });
    const canvas = await factories.createPage(homeDriveId, {
      type: 'CANVAS',
      title: 'Canvas scrollbar',
      content: '<style>#authored::-webkit-scrollbar{width:19px}</style>'
        + '<div id="nested" style="height:80px;overflow:auto;color:var(--text-muted,rebeccapurple)"><p style="height:200px">Canvas preview</p></div>'
        + '<div id="authored" style="height:80px;overflow:auto"><p style="height:200px">Authored scrollbar</p></div>'
        + '<div id="thin" class="scrollbar-thin" style="height:80px;overflow:auto"><p style="height:200px">Thin scrollbar</p></div>'
        + '<div id="hover" class="middle-section-scroll" style="height:80px;overflow:auto"><p style="height:200px">Hover scrollbar</p></div>'
        + '<div id="hidden" style="height:80px;overflow:auto;scrollbar-width:none"><p style="height:200px">Hidden scrollbar</p></div>'
        + '\n' + '<p>Canvas content</p>\n'.repeat(140),
    });
    await page.goto(imagoPath(homeDriveId, `files/${canvas.id}`));
    const object = pageColumn(page);
    const iframe = object.locator('iframe');
    await expect(iframe).toBeVisible({ timeout: 45_000 });
    const sandbox = await iframe.getAttribute('sandbox');
    expect(sandbox?.split(/\s+/)).toContain('allow-scripts');
    expect(sandbox?.split(/\s+/)).not.toContain('allow-same-origin');
    const preview = iframe.contentFrame();
    const nested = preview.locator('#nested');
    await expect(nested).toBeVisible();
    const nativeWidth = (node: Locator) => node.evaluate((element) =>
      getComputedStyle(element, '::-webkit-scrollbar').width);
    expect(await nativeWidth(nested)).toBe('10px');
    await expect(nested).toHaveCSS('color', 'rgb(102, 51, 153)');
    expect(await nativeWidth(preview.locator('#authored'))).toBe('19px');
    const thin = preview.locator('#thin');
    const thumbColor = (node: Locator) => node.evaluate((element) =>
      getComputedStyle(element, '::-webkit-scrollbar-thumb').backgroundColor);
    expect(await nativeWidth(thin)).toBe('4px');
    expect(await thumbColor(thin)).not.toBe('rgba(0, 0, 0, 0)');
    const hover = preview.locator('#hover');
    expect(await nativeWidth(hover)).toBe('6px');
    expect(await thumbColor(hover)).toBe('rgba(0, 0, 0, 0)');
    await hover.hover();
    await expect.poll(() => thumbColor(hover)).not.toBe('rgba(0, 0, 0, 0)');
    expect(await nested.evaluate((element) => {
      element.scrollTop = 50;
      return element.scrollTop;
    })).toBe(50);
    await expect(preview.locator('#hidden')).toHaveCSS('scrollbar-width', 'none');
    await page.emulateMedia({ forcedColors: 'active' });
    await expect.poll(() => nativeWidth(nested)).toBe('auto');
    await expect(preview.locator('#hidden')).toHaveCSS('scrollbar-width', 'none');

    await page.emulateMedia({ forcedColors: 'none' });
    await object.getByRole('tab', { name: 'Code', exact: true }).click();
    const monaco = object.locator('.monaco-editor').first();
    await expect(monaco).toBeVisible({ timeout: 15_000 });
    await monaco.hover();
    expect(await monaco.evaluate((element) => {
      const style = getComputedStyle(element);
      return style.getPropertyValue('--vscode-scrollbarSlider-background').trim()
        === style.getPropertyValue('--pagespace-scrollbar-thumb').trim();
    })).toBe(true);
    const slider = monaco.locator('.scrollbar.vertical > .slider').first();
    await expect(slider).toBeVisible();
    const sliderColors = await slider.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--pagespace-scrollbar-thumb)';
      element.append(probe);
      const expected = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return [getComputedStyle(element).backgroundColor, expected];
    });
    expect(sliderColors[0]).toBe(sliderColors[1]);
    expect(sliderColors[0]).not.toBe('rgba(0, 0, 0, 0)');
    await page.emulateMedia({ forcedColors: 'active' });
    await expect(monaco).toHaveClass(/hc-(light|black)/);
    const highContrastThumb = await slider.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(highContrastThumb).not.toBe('rgba(0, 0, 0, 0)');
    expect(highContrastThumb).not.toBe(sliderColors[0]);
  });

  test('Windows desktop chrome excludes the document head from native drag and maximize fallback', async ({ page }) => {
    const file = await factories.createPage(homeDriveId, { title: 'Document drag regression' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript({
      content: `
        window.maximizeCalls = 0;
        window.electron = { isDesktop: true, window: { toggleMaximize: () => window.maximizeCalls++ } };
        ${desktopDoubleClickScript}
      `,
    });
    await page.goto(imagoPath(homeDriveId, `files/${file.id}`));
    await expect(shell(page)).toHaveAttribute('data-desktop-frame', '');
    await page.addStyleTag({ content: buildDesktopCss(false) });

    const header = pageColumn(page).locator('header').first();
    const breadcrumb = header.getByText(file.title, { exact: true });
    await expect(breadcrumb).toBeVisible();
    const tabBar = page.getByRole('tablist', { name: 'Open pages' });
    const appRegion = (node: Locator) =>
      node.evaluate((element) => getComputedStyle(element).getPropertyValue('-webkit-app-region'));
    expect(await appRegion(header)).toBe('none');
    expect(await appRegion(tabBar)).toBe('drag');
    expect(await appRegion(rail(page))).toBe('drag');
    expect(await appRegion(tabBar.getByRole('tab', { selected: true }))).toBe('no-drag');

    await header.dblclick({ position: { x: 12, y: 12 } });
    await breadcrumb.dblclick();
    const maximizeCalls = () => page.evaluate(() => Reflect.get(window, 'maximizeCalls'));
    expect(await maximizeCalls()).toBe(0);
    // Positive control for the injected listener, outside the Imago frame.
    const classicRegions = await page.evaluate(() => {
      const classicHeader = document.createElement('header');
      const action = document.createElement('button');
      const icon = document.createElement('span');
      action.append(icon);
      classicHeader.append(action);
      document.body.append(classicHeader);
      icon.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      const controlCalls = Reflect.get(window, 'maximizeCalls');
      classicHeader.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return [getComputedStyle(classicHeader).getPropertyValue('-webkit-app-region'), controlCalls];
    });
    expect(classicRegions).toEqual(['drag', 0]);
    expect(await maximizeCalls()).toBe(1);

    await page.setViewportSize({ width: 580, height: 900 });
    await expect(shell(page)).toHaveAttribute('data-tier', 'phone');
    await expect(shell(page)).toHaveAttribute('data-desktop-frame', '');
    const phoneTitle = header.getByText(file.title, { exact: true });
    await expect(phoneTitle).toBeVisible();
    expect(await appRegion(header)).toBe('none');
    expect(await appRegion(page.locator('[data-slot="rail"]'))).toBe('none');
    await phoneTitle.dblclick();
    expect(await maximizeCalls()).toBe(1);

    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(shell(page)).toHaveAttribute('data-tier', 'desktop');
    const chatSpacer = imagoColumn(page).locator('[data-desktop-mac-drag]');
    expect(await appRegion(chatSpacer)).toBe('none');
    await page.addStyleTag({ content: buildDesktopCss(true) });
    expect(await appRegion(chatSpacer)).toBe('drag');
    await expect.poll(async () => {
      const bounds = await chatSpacer.boundingBox();
      return bounds !== null && bounds.width > 0 && bounds.height > 0;
    }).toBe(true);
    expect(await appRegion(header)).toBe('none');
  });

  test('the object and Imago share a moving edge and rapid reversal restores the seam', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const file = await factories.createPage(homeDriveId, { title: 'Pane motion proof' });
    const files = imagoPath(homeDriveId, 'files');
    const filePath = imagoPath(homeDriveId, `files/${file.id}`);
    await page.goto(files);
    await hydrated(page);
    await expect(listPane(page).locator(`a[href="${filePath}"]`)).toBeVisible();
    const frames = await page.evaluate(async (path) => {
      const list = document.querySelector<HTMLElement>('[data-slot="list"]')!;
      const object = document.querySelector<HTMLElement>('[data-slot="object"]')!;
      const chat = document.querySelector<HTMLElement>('[data-slot="chat"]')!;
      const open = list.querySelector<HTMLAnchorElement>(`a[href="${path}"]`);
      if (!open) throw new Error('No page row');
      const sample = () => ({
        leftEdge: list.getBoundingClientRect().right,
        objectStart: object.getBoundingClientRect().left,
        rightEdge: object.getBoundingClientRect().right,
        chatStart: chat.getBoundingClientRect().left,
        objectWidth: object.getBoundingClientRect().width,
      });
      const initial = sample();
      open.click();
      const samples = [];
      let committedAt = 0;
      do {
        await new Promise(requestAnimationFrame);
        if (committedAt === 0 && object.dataset.placement === 'inline') committedAt = performance.now();
        samples.push(sample());
      } while (committedAt === 0 || performance.now() < committedAt + 420);
      return [initial, ...samples];
    }, filePath);
    await page.waitForURL(pathnameIs(filePath));
    const finalWidth = frames[frames.length - 1]?.objectWidth ?? 0;
    expect(finalWidth).toBeGreaterThan(400);
    const moving = frames.filter(frame => frame.objectWidth > 0 && frame.objectWidth < finalWidth - 1);
    expect(moving.length).toBeGreaterThan(2);
    expect(moving.every(frame => Math.abs(frame.leftEdge - frame.objectStart) < 1)).toBe(true);
    expect(moving.every(frame => Math.abs(frame.rightEdge - frame.chatStart) < 1)).toBe(true);
    await testInfo.attach('coordinated pane edges per frame', {
      body: Buffer.from(JSON.stringify(frames, null, 2)), contentType: 'application/json',
    });

    const sidebar = listPane(page);
    const reversal = await page.evaluate(async () => {
      const list = document.querySelector<HTMLElement>('[data-slot="list"]')!;
      const object = document.querySelector<HTMLElement>('[data-slot="object"]')!;
      const chat = document.querySelector<HTMLElement>('[data-slot="chat"]')!;
      const sheet = object.querySelector<HTMLElement>('.floating-sheet')!;
      const close = list.querySelector<HTMLButtonElement>('[aria-label="Close sidebar"]')!;
      const sample = () => {
        const listRect = list.getBoundingClientRect();
        const objectRect = object.getBoundingClientRect();
        const sheetRect = sheet.getBoundingClientRect();
        return {
          width: listRect.width,
          leftGap: objectRect.left - listRect.right,
          rightGap: chat.getBoundingClientRect().left - objectRect.right,
          sheetGap: sheetRect.left - objectRect.left,
          bottomGap: window.innerHeight - sheetRect.bottom,
        };
      };
      const hold = (transitions: CSSTransition[], fraction: number) => {
        for (const transition of transitions) {
          transition.currentTime = Number(transition.effect!.getComputedTiming().endTime) * fraction;
        }
        return sample();
      };
      const transitionTo = (button: HTMLButtonElement, placement: string) => new Promise<CSSTransition[]>(resolve => {
        const observer = new MutationObserver(() => {
          if (list.dataset.placement !== placement) return;
          observer.disconnect();
          const transitions = [list, object, chat, sheet].flatMap(pane => pane.getAnimations())
            .filter((animation): animation is CSSTransition => animation instanceof CSSTransition);
          for (const transition of transitions) transition.pause();
          resolve(transitions);
        });
        observer.observe(list, { attributes: true, attributeFilter: ['data-placement'] });
        button.click();
      });
      const before = sample();
      close.focus();
      // Observe the placement commit and hold the actual CSS transitions before a frame can elapse.
      const closing = await transitionTo(close, 'hidden');
      const mid = hold(closing, 0.35);
      const show = object.querySelector<HTMLButtonElement>('[aria-label="Show sidebar"]')!;
      const handedOff = document.activeElement === show;
      const opening = await transitionTo(show, 'inline');
      const resumed = hold(opening, 0);
      const reopening = hold(opening, 0.5);
      // Hold the opening seam under the mouse, then restore normal animation as the pointer goes down.
      const seam = document.querySelector('[aria-label="Resize sidebar"]')!;
      seam.addEventListener('pointerdown', () => {
        for (const transition of opening) transition.play();
      }, { capture: true, once: true });
      return { before, mid, resumed, reopening, handedOff };
    });
    expect(reversal.handedOff).toBe(true);
    expect(reversal.mid.width).toBeGreaterThan(0);
    expect(reversal.mid.width).toBeLessThan(reversal.before.width);
    expect(Math.abs(reversal.resumed.width - reversal.mid.width)).toBeLessThan(1);
    expect(reversal.reopening.width).toBeGreaterThan(reversal.resumed.width);
    expect(reversal.reopening.width).toBeLessThan(reversal.before.width);
    expect(reversal.before.sheetGap).toBe(10);
    expect(reversal.mid.sheetGap).toBeGreaterThan(0);
    expect(reversal.mid.sheetGap).toBeLessThan(10);
    expect(Math.abs(reversal.resumed.sheetGap - reversal.mid.sheetGap)).toBeLessThan(0.1);
    expect(reversal.reopening.sheetGap).toBeGreaterThan(reversal.resumed.sheetGap);
    for (const frame of [reversal.mid, reversal.resumed, reversal.reopening]) {
      expect(Math.abs(frame.leftGap)).toBeLessThan(1);
      expect(Math.abs(frame.rightGap)).toBeLessThan(1);
      expect(frame.bottomGap).toBe(0);
    }
    await testInfo.attach('held reversal geometry', {
      body: Buffer.from(JSON.stringify(reversal, null, 2)), contentType: 'application/json',
    });
    const sidebarSeam = page.getByRole('separator', { name: 'Resize sidebar' });
    const sidebarHit = await sidebarSeam.boundingBox();
    if (sidebarHit === null) throw new Error('No sidebar resize seam');
    await page.mouse.move(sidebarHit.x + sidebarHit.width / 2, sidebarHit.y + sidebarHit.height / 2);
    await page.mouse.down();
    const duringResize = await pageColumn(page).locator('.floating-sheet').evaluate(async (sheet) => {
      const style = getComputedStyle(sheet);
      const sample = () => ({
        middleEdge: sheet.parentElement?.getBoundingClientRect().left,
        gutter: style.marginLeft,
        radius: style.borderTopLeftRadius,
      });
      const before = sample();
      for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
      return [before, sample()];
    });
    expect(parseFloat(duringResize[0].gutter)).toBeLessThan(10);
    expect(duringResize[1]).toEqual(duringResize[0]);
    await page.mouse.up();
    await expect.poll(() => widthOf(sidebar)).toBe(reversal.before.width);
    await expect(pageColumn(page).locator('.floating-sheet')).toHaveCSS('margin-left', '10px');

    const seam = page.getByRole('separator', { name: 'Resize Imago' });
    await seam.focus();
    await page.keyboard.press('Home');
    await expect(seam).toHaveAttribute('aria-valuenow', '300');
    await expect.poll(() => widthOf(imagoColumn(page))).toBe(300);
    const hit = await seam.boundingBox();
    if (hit === null) throw new Error('No resize seam');
    const x = hit.x + hit.width / 2;
    const y = hit.y + hit.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 35, y, { steps: 4 });
    await expect.poll(() => widthOf(imagoColumn(page))).toBe(335);
    await page.mouse.up();
    await expect(seam).toHaveAttribute('aria-valuenow', '335');

    await page.goBack();
    await page.waitForURL(pathnameIs(files));
    await expect(shell(page)).toHaveAttribute('data-imago', 'ground');
    await page.goForward();
    await page.waitForURL(pathnameIs(filePath));
    await expect.poll(() => widthOf(imagoColumn(page))).toBe(335);
  });

  test('the floating Imago sheet clips its exit and restores its shadow on reversal', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(imagoPath(homeDriveId));
    await hydrated(page);
    const chat = imagoColumn(page);
    const composer = chat.getByLabel('Message Imago', { exact: true });
    await expect(composer).toBeEditable({ timeout: 30_000 });
    await composer.fill('Keep this draft');
    await tag(composer, 'original composer');

    const trace = await page.evaluate(async () => {
      const slot = document.querySelector<HTMLElement>('[data-slot="chat"]')!;
      const sheet = slot.querySelector<HTMLElement>('.floating-sheet')!;
      const close = slot.querySelector<HTMLButtonElement>('[aria-label="Close Imago"]')!;
      const sample = () => ({
        width: slot.getBoundingClientRect().width,
        bottomGap: window.innerHeight - sheet.getBoundingClientRect().bottom,
        overflow: getComputedStyle(slot).overflowX,
        shadow: getComputedStyle(sheet).boxShadow,
        sheetMounted: slot.querySelector('.floating-sheet') === sheet,
        inert: slot.inert,
      });
      const open = sample();
      close.click();
      // Hold the exit halfway: on a slow machine it can end before a few frames have passed.
      let exit: Animation[] = [];
      for (let frame = 0; frame < 60 && exit.length === 0; frame++) {
        await Promise.resolve();
        exit = slot.getAnimations().filter((animation) => animation instanceof CSSTransition);
        if (exit.length === 0) await new Promise(requestAnimationFrame);
      }
      if (exit.length === 0) throw new Error('The exit never started');
      for (const animation of exit) {
        animation.pause();
        animation.currentTime = Number(animation.effect!.getComputedTiming().duration) / 2;
      }
      const closing = sample();
      const ask = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="empty"] button')]
        .find((button) => button.textContent?.trim() === 'Ask Imago');
      if (ask === undefined) throw new Error('Missing empty middle action');
      ask.click();
      for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
      return { open, closing, reversing: sample() };
    });

    expect(trace.open.overflow).toBe('visible');
    expect(trace.open.bottomGap).toBe(0);
    expect(trace.open.shadow).not.toBe('none');
    expect(trace.closing).toMatchObject({ overflow: 'clip', bottomGap: 0, shadow: trace.open.shadow, sheetMounted: true, inert: true });
    expect(trace.closing.width).toBeGreaterThan(0);
    expect(trace.closing.width).toBeLessThan(trace.open.width);
    expect(trace.reversing).toMatchObject({ overflow: 'visible', bottomGap: 0, shadow: trace.open.shadow, sheetMounted: true, inert: false });
    await expect.poll(() => widthOf(chat)).toBe(trace.open.width);
    await expect(composer).toHaveValue('Keep this draft');
    expect(await probeOf(composer)).toBe('original composer');
    await chat.getByRole('button', { name: 'Close Imago', exact: true }).click();
    await expect.poll(() => widthOf(chat)).toBe(0);
    await expect(chat.locator('.floating-sheet')).toHaveCount(0);
    await expect(chat).toHaveCSS('overflow-x', 'clip');
    const empty = page.locator('[data-slot="empty"]');
    await expect.poll(async () => (await sheetGeometry(empty)).gaps).toEqual([10, 10, 0, 0]);
    await testInfo.attach('floating sheet during close and reversal', {
      body: Buffer.from(JSON.stringify(trace, null, 2)), contentType: 'application/json',
    });
  });

  /**
   * Every list-pane width painted from the click until the pane settles, one sample per
   * animation frame. Under a transition the pane passes through widths between closed and
   * open; with none it jumps straight there.
   */
  const paintedListWidths = async (page: Page): Promise<number[]> => {
    // Every drive tool now has a left pane of its own, so start where the left pane is closed:
    // the chat with its history hidden. Files then slides its list open from width 0.
    await page.goto(imagoPath(homeDriveId));
    const hide = await whenHydrated(page, listPane(page).getByRole('button', { name: 'Close sidebar', exact: true }));
    await hide.click();
    await expect.poll(() => widthOf(listPane(page))).toBe(0);
    const files = railLink(page, 'Pages');
    await page.evaluate(() => {
      const pane = document.querySelector('[data-slot="list"]');
      const record = window as Window & { __widths?: number[] };
      record.__widths = [];
      const sample = () => {
        if (pane) record.__widths?.push(pane.getBoundingClientRect().width);
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await files.click();
    await page.waitForURL(pathnameIs(imagoPath(homeDriveId, 'files')));
    await expect(shell(page)).toHaveAttribute('data-list', 'list');
    // Well past the 320ms pane transition, so a settled width is the final one.
    await page.waitForTimeout(800);
    return page.evaluate(() => (window as Window & { __widths?: number[] }).__widths ?? []);
  };

  const inBetween = (widths: number[]): number[] => {
    const open = widths[widths.length - 1];
    return widths.filter((width) => width > 0 && width < open);
  };

  test('under reduced motion, stages switch with no transition', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });

    const widths = await paintedListWidths(page);
    expect(widths[0]).toBe(0);
    expect(widths[widths.length - 1]).toBeGreaterThan(0);
    expect(inBetween(widths), `painted widths: ${widths.join(', ')}`).toEqual([]);
    const seconds = await listPane(page).evaluate((node) =>
      parseFloat(getComputedStyle(node).transitionDuration),
    );
    expect(seconds).toBeLessThan(0.001);
  });

  test('negative control: with motion allowed, the same switch animates through in-between widths', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    const widths = await paintedListWidths(page);
    expect(inBetween(widths).length, `painted widths: ${widths.join(', ')}`).toBeGreaterThan(0);
    const seconds = await listPane(page).evaluate((node) =>
      parseFloat(getComputedStyle(node).transitionDuration),
    );
    expect(seconds).toBeCloseTo(0.32, 2);
  });
});

test.describe('signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  // The user this test signs in, and every row that hangs off them, goes when it ends.
  let created: string[] = [];
  test.afterEach(async () => {
    await deleteUsers(created);
    created = [];
  });

  test('an imago path redirects to sign-in and returns there after signing in', async ({ page }) => {
    const user = await imagoUser('Signed-out e2e');
    created = [user.id];
    const driveId = user.homeDriveId;
    const requested = imagoPath(driveId, 'files');

    await page.goto(requested);

    await page.waitForURL(pathnameIs('/auth/signin'));
    const next = new URL(page.url()).searchParams.get('next');
    expect(next).toBe(requested);
    expect(await page.context().cookies()).not.toContainEqual(
      expect.objectContaining({ name: 'session' }),
    );

    await page.goto(await emailedMagicLink(user.id, next ?? ''));

    await page.waitForURL(pathnameIs(requested));
    await expect(shell(page)).toHaveAttribute('data-section', 'files');
    await expect(railLink(page, 'Pages')).toHaveAttribute('aria-current', 'page');
    expect(await page.context().cookies()).toContainEqual(
      expect.objectContaining({ name: 'session' }),
    );
  });
});
