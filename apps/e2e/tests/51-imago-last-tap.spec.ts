import type { Page, Route } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { test, expect } from '../fixtures/auth.fixture';
import { imagoPath, pathnameIs } from '../fixtures/imago.fixture';
import { getSeedState } from '../fixtures/seed-state';

/**
 * # The last tap wins
 *
 * A tap in Imago's sidebar starts a navigation, and nothing the viewer does to the sidebar after
 * it may cancel or replace that navigation while its route is on the way: not tapping the middle,
 * Escape, the hotkey, the close button or Back. Each route is held on the network until the
 * sidebar has been closed, prefetches included.
 */

/** A route may compile first on a dev server: slow is not lost. */
const LANDS = { timeout: 30_000 };

/** At `path`, or at the view of it that Tasks forwards to. */
const at = (path: string) => (url: URL) => url.pathname === path || (path.endsWith('/tasks') && url.pathname.startsWith(`${path}/view/`));

const drawer = (page: Page) => page.getByRole('dialog', { name: 'Sidebar' });
const opener = (page: Page) => page.locator('main, [role="main"]').getByRole('button', { name: /^Open sidebar/ });
const rail = (page: Page) => page.getByRole('navigation', { name: 'Sections' });
const row = (page: Page, name: string) =>
  drawer(page).getByRole('navigation').getByLabel(name, { exact: true });

/** Holds every route payload for these paths; documents pass. */
const hold = async (page: Page, paths: readonly string[]) => {
  const waiting = new Map<string, Route[]>();
  let released: readonly string[] = [];
  await page.route((url) => paths.includes(url.pathname) && url.searchParams.has('_rsc'), async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (released.includes(path)) return route.continue();
    waiting.set(path, [...(waiting.get(path) ?? []), route]);
  });
  return {
    /** Lets one path's payloads through. The router may have given one up by then. */
    release: async (path: string) => {
      released = [...released, path];
      for (const route of waiting.get(path) ?? []) await route.continue().catch(() => undefined);
    },
    asked: (path: string) => (waiting.get(path)?.length ?? 0) > 0,
  };
};

type Close = { readonly how: string; readonly run: (page: Page) => Promise<unknown> };

const phoneCloses: readonly Close[] = [
  { how: 'tapping the middle', run: (page) => page.mouse.click(372, 500) },
  { how: 'Escape', run: (page) => page.keyboard.press('Escape') },
  { how: 'the sidebar hotkey', run: (page) => page.keyboard.press('ControlOrMeta+b') },
  { how: 'Back', run: (page) => page.evaluate(() => window.history.back()) },
];

const wideCloses: readonly Close[] = [
  { how: 'tapping the middle', run: (page) => page.mouse.click(700, 500) },
  { how: 'Close sidebar', run: (page) => page.locator('[data-slot="list"]').getByRole('button', { name: 'Close sidebar' }).click() },
  { how: 'the sidebar hotkey', run: (page) => page.keyboard.press('ControlOrMeta+b') },
  { how: 'its own icon', run: (page) => rail(page).locator('[aria-expanded="true"]').first().click() },
];

test.describe('the last tap wins', () => {
  let home: string;
  let channel: string;
  let file: string;

  test.beforeAll(async () => {
    const { userId } = getSeedState();
    home = (await provisionHomeDriveIfNeeded(userId)).driveId;
    channel = (await factories.createPage(home, { title: 'last-tap', type: 'CHANNEL' })).id;
    file = (await factories.createPage(home, { title: 'Last tap file' })).id;
  });

  /** From where, the row tapped, and where it must end. */
  const pairs = () => [
    { from: imagoPath(home, `messages/${channel}`), tap: 'Chat', to: imagoPath(home) },
    { from: imagoPath(home, `files/${file}`), tap: 'Messages', to: imagoPath(home, 'messages') },
    { from: imagoPath(home, 'agents'), tap: 'Tasks', to: imagoPath(home, 'tasks') },
  ];

  /** Starts at `from`, come to from the calendar inside the app, so Back is the router's. */
  const arrive = async (page: Page, from: string) => {
    await page.goto(imagoPath(home, 'calendar'));
    await expect(page.locator('[data-section][data-hydrated]')).toHaveCount(1, LANDS);
    await page.evaluate((path) => {
      (window as unknown as { next: { router: { push(href: string): void } } }).next.router.push(path);
    }, from);
    await expect(page).toHaveURL(pathnameIs(from), LANDS);
  };

  for (const close of phoneCloses) {
    test(`phone: closing by ${close.how} right after the tap`, async ({ page }) => {
      test.slow();
      await page.setViewportSize({ width: 390, height: 844 });
      for (const { from, tap, to } of pairs()) {
        const routes = await hold(page, [to]);
        await arrive(page, from);
        await opener(page).click();
        await row(page, tap).click();
        // The sidebar shuts itself at the tap: the viewer opens it again to look, then closes it.
        if (await drawer(page).count() === 0) await opener(page).click();
        await expect(drawer(page)).toBeVisible();
        await close.run(page);
        await expect(drawer(page)).toHaveCount(0);
        await routes.release(to);
        await expect(page, `${from} → ${tap}, closed by ${close.how}`).toHaveURL(at(to), LANDS);
        await expect(drawer(page)).toHaveCount(0);
        // The step before is still the place it was tapped from.
        await page.waitForTimeout(300);
        await page.goBack();
        await expect(page).toHaveURL(pathnameIs(from), LANDS);
        await page.unrouteAll({ behavior: 'ignoreErrors' });
      }
    });
  }

  test('phone: one tap, then the middle a moment later, as a thumb does it', async ({ page }) => {
    test.slow();
    await page.setViewportSize({ width: 390, height: 844 });
    for (const { from, tap, to } of pairs()) {
      const routes = await hold(page, [to]);
      await arrive(page, from);
      await opener(page).click();
      await row(page, tap).click();
      await page.waitForTimeout(100);
      await page.mouse.click(372, 500);
      await expect(drawer(page)).toHaveCount(0);
      await routes.release(to);
      await expect(page, `${from} → ${tap}`).toHaveURL(at(to), LANDS);
      await page.waitForTimeout(500);
      await expect(page, `${from} → ${tap}, settled`).toHaveURL(at(to));
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });

  for (const close of wideCloses) {
    test(`800px: closing by ${close.how} right after the tap`, async ({ page }) => {
      test.slow();
      await page.setViewportSize({ width: 800, height: 844 });
      for (const { from, tap, to } of pairs()) {
        const routes = await hold(page, [to]);
        await arrive(page, from);
        await rail(page).getByRole('link', { name: tap, exact: true }).click();
        await close.run(page);
        await routes.release(to);
        await expect(page, `${from} → ${tap}, closed by ${close.how}`).toHaveURL(at(to), LANDS);
        await page.unrouteAll({ behavior: 'ignoreErrors' });
      }
    });
  }

  for (const width of [390, 800]) {
    test(`${width}px: of two quick taps the second wins`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const [first, second] = [imagoPath(home, 'tasks'), imagoPath(home, 'messages')];
      const routes = await hold(page, [first, second]);
      await arrive(page, imagoPath(home, `files/${file}`));
      const tap = async (name: string) => {
        if (width !== 390) return rail(page).getByRole('link', { name, exact: true }).click();
        if (await drawer(page).count() === 0) await opener(page).click();
        await row(page, name).click();
      };
      await tap('Tasks');
      await tap('Messages');
      // The first answer comes last.
      await routes.release(second);
      await expect(page).toHaveURL(pathnameIs(second), LANDS);
      await routes.release(first);
      await page.waitForTimeout(500);
      await expect(page).toHaveURL(pathnameIs(second), LANDS);
      await expect(page.locator('[data-slot="list"]').getByText('last-tap').first()).toBeVisible();
    });
  }
});
