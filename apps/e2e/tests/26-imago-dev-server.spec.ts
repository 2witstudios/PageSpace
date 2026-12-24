import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { seedUser, type SeededUser } from '../support/db';
import { consentCookie } from '../fixtures/consent.fixture';
import { deleteUsers, imagoHomePath, imagoPath, pathnameIs } from '../fixtures/imago.fixture';

/**
 * # Imago's mutations pass web's own checks, and Imago hydrates under `next dev`
 *
 * Imago is part of apps/web, so its browser code calls `/api` on the origin that served it with
 * the same `session` cookie (IMG-1.3, IMX-3.1). The first block proves the one CSRF path and the
 * one origin check through the run's origin: a valid token from that origin passes, and an
 * unlisted origin or a bad token does not.
 *
 * ## Hydration under `next dev` (IMG-1.2a)
 *
 * React's development build needs eval, so web's CSP allows 'unsafe-eval' under `next dev` only.
 * The last block opens /d on a dev server in a real browser and proves the shell hydrates:
 * the shell marks itself data-hydrated, and clicking a rail link navigates on the client (a JS
 * property tagged on the rail survives, which a document load cannot keep). Without the dev rule
 * in apps/web/src/middleware/security-headers.ts it fails: Chromium reports `'unsafe-eval' is not
 * an allowed source` and the shell never marks itself hydrated.
 *
 * ## Requires
 *
 *  - The CI e2e topology (see spec 27), with `ORIGIN_VALIDATION_MODE` unset or `block`.
 *  - apps/web also running under `next dev`, reachable at `E2E_DEV_URL`
 *    (default http://localhost:3101). Beside a production server from the same checkout, start it
 *    with its own build directory: `NEXT_DIST_DIR=.next-dev bun run dev --port 3101`.
 */

const DEV_URL = process.env.E2E_DEV_URL ?? 'http://localhost:3101';
const UNLISTED_ORIGIN = 'https://not-allowed.example';

// An idempotent, DB-only mutation behind session auth + CSRF + origin validation.
const MUTATION_PATH = '/api/notifications/read-all';

test.describe("imago's mutations on web's origin", () => {
  let user: SeededUser;

  test.beforeAll(async () => {
    user = await seedUser();
  });

  test.afterAll(async () => {
    await deleteUsers([user.userId]);
  });

  const csrfToken = async (request: APIRequestContext): Promise<string> => {
    const response = await request.get('/api/auth/csrf', {
      headers: { cookie: `session=${user.sessionToken}` },
    });
    expect(response.status(), 'GET /api/auth/csrf').toBe(200);
    const body: unknown = await response.json();
    expect(body).toEqual({ csrfToken: expect.any(String) });
    return (body as { csrfToken: string }).csrfToken;
  };

  const mutate = (request: APIRequestContext, headers: Record<string, string>) =>
    request.patch(MUTATION_PATH, {
      headers: { cookie: `session=${user.sessionToken}`, ...headers },
      maxRedirects: 0,
    });

  test('a mutation from the origin that serves imago, with a valid CSRF token, passes', async ({ request, baseURL }) => {
    const response = await mutate(request, {
      origin: new URL(baseURL!).origin,
      'x-csrf-token': await csrfToken(request),
    });

    expect(response.status(), await response.text()).toBe(200);
    expect(await response.json()).toEqual({ success: true });
  });

  test('negative control: the same mutation from an unlisted origin is rejected', async ({ request }) => {
    const response = await mutate(request, {
      origin: UNLISTED_ORIGIN,
      'x-csrf-token': await csrfToken(request),
    });

    expect(response.status()).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'ORIGIN_INVALID' });
  });

  test('negative control: the same origin without a valid CSRF token is rejected', async ({ request, baseURL }) => {
    const response = await mutate(request, {
      origin: new URL(baseURL!).origin,
      'x-csrf-token': 'not-a-csrf-token',
    });

    expect(response.status()).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'CSRF_TOKEN_INVALID' });
  });
});

type Probed = HTMLElement & { __probe?: string };

const railLink = (page: Page, name: string): Locator =>
  page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name, exact: true });

test.describe('imago under next dev in a browser', () => {
  let user: SeededUser;
  let homeDriveId: string;

  test.beforeAll(async () => {
    user = await seedUser();
    ({ driveId: homeDriveId } = await provisionHomeDriveIfNeeded(user.userId));
  });

  test.afterAll(async () => {
    await deleteUsers([user.userId]);
  });

  test('/d hydrates and navigates on the client', async ({ browser }) => {
    // The dev server compiles the shell on its first request.
    test.setTimeout(120_000);
    // Its own context: the suite's storageState belongs to the proxy origin's user.
    const context = await browser.newContext({ storageState: undefined });
    await context.addCookies([{ name: 'session', value: user.sessionToken, url: DEV_URL }, consentCookie(new URL(DEV_URL))]);
    const page = await context.newPage();
    const evalBlocked: string[] = [];
    page.on('pageerror', (error) => {
      if (error.message.includes('unsafe-eval')) evalBlocked.push(error.message);
    });
    page.on('console', (message) => {
      if (message.text().includes('unsafe-eval')) evalBlocked.push(message.text());
    });

    try {
      const response = await page.goto(new URL(imagoHomePath, DEV_URL).toString());
      const csp = response?.headers()['content-security-policy'] ?? '';
      expect(csp, 'the dev server serves the development CSP').toContain("'unsafe-eval'");

      await page.waitForURL(pathnameIs(imagoPath(homeDriveId)));
      const files = railLink(page, 'Pages');
      await expect(files).toBeVisible();

      // Server-rendered markup is visible before hydration; the shell says when React has it.
      await expect(page.locator('[data-section][data-hydrated]')).toHaveCount(1, { timeout: 60_000 });
      const rail = page.getByRole('navigation', { name: 'Sections' });
      await rail.evaluate((node) => {
        (node as Probed).__probe = 'rail';
      });

      await files.click();
      await page.waitForURL(pathnameIs(imagoPath(homeDriveId, 'files')));
      await expect(page.locator('[data-section]')).toHaveAttribute('data-section', 'files');
      expect(
        await rail.evaluate((node) => (node as Probed).__probe ?? null),
        'the rail survives a client navigation',
      ).toBe('rail');
      expect(evalBlocked, 'no eval blocked by CSP').toEqual([]);
    } finally {
      await context.close();
    }
  });
});
