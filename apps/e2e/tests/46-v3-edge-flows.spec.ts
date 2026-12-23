import { randomBytes, createHash } from 'crypto';
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { db } from '@pagespace/db/db';
import { pendingInvites } from '@pagespace/db/schema/pending-invites';
import { emailUnsubscribeTokens } from '@pagespace/db/schema/auth';
import { seedUser } from '../support/db';
import { sessionPost } from '../support/http';
import { authedContext } from '../fixtures/chat.fixture';
import { anonymousContext } from '../fixtures/agent-signup.fixture';
import { hashToken, getTokenPrefix } from '@pagespace/lib/auth/token-utils';

/**
 * IMX-1.2: the Imago-styled (v3) sign-in and edge pages, end to end, as the web image ships them
 * (NEXT_PUBLIC_IMAGO_V3_AUTH=true, set on CI's web build exactly as docker-images.yml sets it).
 *
 * Every page here renders through AuthLayout, whose v3 branch is AuthFrame; its root carries
 * `data-auth-frame`, so that attribute is the stable proof a page shipped in the v3 look (the
 * classic branch renders AuthShell or nothing, never the attribute).
 *
 * CI's web runs WITHOUT the runtime IMAGO_ENABLED, so every destination below is the classic one
 * (/dashboard/…, /settings/notifications): the v3 look must never send anyone to an /imago that
 * the deployment does not serve (every deployment runs this same image, and some keep Imago off). The /dashboard →
 * /imago forwarding itself (IMX-1.3) is proved by the middleware's unit tests, not here: turning
 * IMAGO_ENABLED on for this job's web would move every classic spec in the run onto Imago.
 *
 * Covered: sign-in (direct, and a signed-out /dashboard deep link reaching it), sign-up (render),
 * a drive invite (render), OAuth consent (scopes, Allow/Deny, and a Deny that returns
 * access_denied to the client), the device flow (/activate approve, then the token endpoint
 * issues a token), unsubscribe (confirm → success), and a drive share link accepted signed in.
 *
 * NOT covered, because each needs an external service this job does not have:
 *   - finishing sign-up or sign-in: magic links need email delivery, passkeys need a WebAuthn
 *     authenticator, Google/Apple need their OAuth servers;
 *   - OAuth consent Allow and a device approval that mints a key: both demand a step-up (passkey
 *     or emailed link) first;
 *   - accepting an invite: it continues into sign-up/sign-in (above).
 * The agent claim screen (/claim), also a v3 edge page, is driven by spec 38.
 */

test.use({ storageState: { cookies: [], origins: [] } });

const openContexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(openContexts.map((c) => c.close()));
  openContexts.length = 0;
});

async function anonymousPage(browser: Parameters<typeof anonymousContext>[0], baseURL: string): Promise<Page> {
  const context = await anonymousContext(browser, baseURL);
  openContexts.push(context);
  return context.newPage();
}

async function signedInPage(
  browser: Parameters<typeof authedContext>[0],
  sessionToken: string,
  baseURL: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await authedContext(browser, sessionToken, baseURL);
  openContexts.push(context);
  return { context, page: await context.newPage() };
}

const v3Frame = (page: Page) => page.locator('[data-auth-frame]');

test.describe('IMX-1.2 v3 edge pages', () => {
  test('sign-in renders in the v3 look, and a signed-out /dashboard deep link reaches it', async ({ browser, baseURL }) => {
    const page = await anonymousPage(browser, baseURL!);

    await page.goto('/auth/signin');
    await expect(v3Frame(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();

    // The iOS-shell rewrite: the URL stays the deep link, the sign-in page renders in place.
    await page.goto('/dashboard/some-drive/some-page');
    await expect(page).toHaveURL(/\/dashboard\/some-drive\/some-page$/);
    await expect(v3Frame(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  });

  test('sign-up renders in the v3 look', async ({ browser, baseURL }) => {
    const page = await anonymousPage(browser, baseURL!);
    await page.goto('/auth/signup');
    await expect(v3Frame(page)).toBeVisible();
  });

  test('a pending drive invite renders the v3 invite card', async ({ browser, baseURL }) => {
    const owner = await seedUser({ driveName: 'Invite Drive E2E' });
    const rawToken = `ps_inv_${randomBytes(24).toString('base64url')}`;
    const email = `invitee-${Date.now()}@example.com`;
    await db.insert(pendingInvites).values({
      tokenHash: hashToken(rawToken),
      email,
      driveId: owner.driveId,
      role: 'MEMBER',
      invitedBy: owner.userId,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });

    const page = await anonymousPage(browser, baseURL!);
    await page.goto(`/invite/${encodeURIComponent(rawToken)}`);
    await expect(v3Frame(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: /invited to Invite Drive E2E/ })).toBeVisible();
    await expect(page.getByText(email).first()).toBeVisible();
    await expect(page.getByRole('link', { name: /Create account & join|Sign in to join/ })).toBeVisible();
  });

  test('OAuth consent shows the scopes with Allow and Deny, and Deny returns access_denied to the client', async ({ browser, baseURL }) => {
    const user = await seedUser();
    const { context, page } = await signedInPage(browser, user.sessionToken, baseURL!);

    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const redirectUri = 'http://127.0.0.1:54321/callback';
    const params = new URLSearchParams({
      client_id: 'pagespace-cli',
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'account',
      state: 'e2e-state',
    });

    // The CLI's loopback listener, stood in for so the redirect has somewhere to land.
    await context.route('http://127.0.0.1:54321/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/plain', body: 'callback' }),
    );

    await page.goto(`/oauth/consent?${params.toString()}`);
    await expect(v3Frame(page)).toBeVisible();
    await expect(page.getByText(/Full access to your PageSpace account/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Allow' })).toBeVisible();

    await page.getByRole('button', { name: 'Deny' }).click();
    await page.waitForURL((url) => url.origin === 'http://127.0.0.1:54321');
    const landed = new URL(page.url());
    expect(landed.pathname).toBe('/callback');
    expect(landed.searchParams.get('error')).toBe('access_denied');
    expect(landed.searchParams.get('state')).toBe('e2e-state');
  });

  test('the device flow: a code approved at /activate lets the device redeem a token', async ({ browser, baseURL, request }) => {
    const start = await request.post('/api/oauth/device_authorization', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      data: new URLSearchParams({ client_id: 'pagespace-cli' }).toString(),
    });
    expect(start.status()).toBe(200);
    const device = (await start.json()) as { device_code: string; user_code: string };

    const poll = () =>
      request.post('/api/oauth/token', {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        data: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: device.device_code,
          client_id: 'pagespace-cli',
        }).toString(),
      });

    const pending = await poll();
    expect(pending.status()).toBe(400);
    expect(((await pending.json()) as { error: string }).error).toBe('authorization_pending');

    const user = await seedUser();
    const { page } = await signedInPage(browser, user.sessionToken, baseURL!);
    await page.goto(`/activate?user_code=${encodeURIComponent(device.user_code)}`);
    await expect(v3Frame(page)).toBeVisible();

    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('button', { name: 'Allow' })).toBeVisible();
    await page.getByRole('button', { name: 'Allow' }).click();
    await expect(page.getByRole('heading', { name: 'Device connected' })).toBeVisible();

    // The device's next poll is answered with a token.
    await expect
      .poll(async () => (await poll()).status(), { timeout: 15_000, intervals: [1_000, 2_000, 5_000] })
      .toBe(200);
  });

  test('unsubscribe: confirming opts out and lands on the success page, with classic preferences', async ({ browser, baseURL }) => {
    const user = await seedUser();
    const token = `ps_unsub_${randomBytes(24).toString('base64url')}`;
    await db.insert(emailUnsubscribeTokens).values({
      tokenHash: hashToken(token),
      tokenPrefix: getTokenPrefix(token),
      userId: user.userId,
      notificationType: 'NEW_DIRECT_MESSAGE',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    const page = await anonymousPage(browser, baseURL!);
    await page.goto(`/unsubscribe?token=${encodeURIComponent(token)}&type=NEW_DIRECT_MESSAGE`);
    await expect(v3Frame(page)).toBeVisible();
    // No runtime IMAGO_ENABLED on this job's web, so preferences are classic's.
    await expect(page.getByRole('link', { name: 'Keep them, manage preferences' })).toHaveAttribute(
      'href',
      '/settings/notifications',
    );

    await page.getByRole('button', { name: 'Yes, unsubscribe me' }).click();
    await page.waitForURL(/\/unsubscribe-success\?type=NEW_DIRECT_MESSAGE/);
    await expect(v3Frame(page)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Manage All Preferences' })).toHaveAttribute(
      'href',
      '/settings/notifications',
    );
  });

  test('a drive share link accepted signed in joins the drive and opens it', async ({ browser, baseURL, request }) => {
    const owner = await seedUser({ driveName: 'Shared Drive E2E' });
    const created = await sessionPost(request, `/api/drives/${owner.driveId}/share-links`, owner, { role: 'MEMBER' });
    expect(created.status()).toBe(201);
    const { rawToken } = (await created.json()) as { rawToken: string };

    const joiner = await seedUser();
    const { page } = await signedInPage(browser, joiner.sessionToken, baseURL!);
    await page.goto(`/s/${encodeURIComponent(rawToken)}`);
    // Signed in, the drive link joins straight away and opens the drive. Classic's path: this
    // job's web does not serve Imago, so nothing forwards it on.
    await page.waitForURL(new RegExp(`/dashboard/${owner.driveId}(?:[/?#]|$)`), { timeout: 30_000 });
  });
});
