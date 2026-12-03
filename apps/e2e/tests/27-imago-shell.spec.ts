import type { Locator, Page } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { test, expect } from '../fixtures/auth.fixture';
import {
  addressIs,
  deleteUsers,
  emailedMagicLink,
  hydrated,
  imagoAllDrivesPath,
  imagoPath,
  imagoUser,
  pathnameIs,
  shell,
} from '../fixtures/imago.fixture';
import { getSeedState } from '../fixtures/seed-state';

/**
 * # The imago shell never remounts (IMG-3.5)
 *
 * The first browser spec for apps/imago. It runs on one origin, as production does: the e2e
 * proxy (support/e2e-proxy.ts) serves /imago from apps/imago and everything else — classic's
 * sign-in and /api included — from web. That is what makes the signed-out round trip real:
 * imago redirects to /auth/signin?next=/imago/…, and sign-in returns to that path on the same
 * origin. (Under `next dev` on its own port imago sends sign-in to web's origin, which then
 * returns to a /imago path web does not serve.)
 *
 * imago runs as a PRODUCTION build (`next build`, served by its standalone server), as it ships:
 * the production CSP has no 'unsafe-eval'. (`next dev` hydrates too, since its CSP adds
 * 'unsafe-eval' in development only; spec 26 proves that.)
 *
 * ## Requires
 *
 *  - The CI e2e topology (.github/workflows/ci.yml, job `e2e`): web, realtime, and the proxy on
 *    E2E_BASE_URL with E2E_IMAGO_TARGET pointing at imago's standalone server, started with
 *    IMAGO_ENABLED=true and WEB_APP_URL set to the proxy's origin.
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

let homeDriveId: string;

test.beforeAll(async () => {
  // The auth fixture's user, given the Home drive every user gets at sign-in.
  ({ driveId: homeDriveId } = await provisionHomeDriveIfNeeded(getSeedState().userId));
});

test.describe('signed in', () => {
  test('/imago lands in Chat with All drives selected', async ({ page }) => {
    await page.goto('/imago');

    await page.waitForURL(addressIs(imagoAllDrivesPath(homeDriveId)));
    await expect(shell(page)).toHaveAttribute('data-section', 'chat');
    // The chat's own list is its history of past chats (IMG-6.5).
    await expect(shell(page)).toHaveAttribute('data-list', 'list');
    await expect(listPane(page).getByRole('region', { name: 'Chat history' })).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Imago', exact: true })).toBeVisible();
    await expect(listPane(page).getByRole('button', { name: 'Showing all drives', exact: true })).toBeVisible();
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
