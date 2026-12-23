import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { creditLedger } from '@pagespace/db/schema/credits';
import { stripeEvents } from '@pagespace/db/schema/subscriptions';
import { CREDIT_PACKS, centsFromDollars, creditPackPriceCents, tierAllowanceCents, tierListPriceCents } from '@pagespace/lib/billing/money-model';
import { looksEncrypted } from '@pagespace/lib/encryption/field-crypto';
import { encryptUserPii, getPiiIndexKey } from '@pagespace/lib/encryption/user-crypto';
import { deleteUsers, hydrated, imagoUser, pathnameIs, signIn, imagoAccountPath, imagoHomePath, type ImagoUser } from '../fixtures/imago.fixture';
import { getBalance } from '../support/db';
import { browserGet } from '../fixtures/browser-api.fixture';
import { CLASSIC_ORIGIN, IMAGO_ORIGIN } from '../support/origins';
import { stripeSignature } from '../support/sign';
import { stripeBrowserScript } from '../support/mock-stripe-browser';

const test = base.extend<{ buyer: ImagoUser & { email: string }; eventIds: string[] }>({
  buyer: async ({}, use) => {
    const buyer = await imagoUser('Plan upgrade buyer');
    try {
      const email = `buyer-${randomUUID()}@example.invalid`;
      const pii = await encryptUserPii({ email, name: buyer.name }, getPiiIndexKey());
      const [row] = await db.update(users).set(pii).where(eq(users.id, buyer.id)).returning({
        email: users.email,
        name: users.name,
      });
      expect(looksEncrypted(row.email) && looksEncrypted(row.name), 'fixture stores encrypted profile fields').toBe(true);
      await use({ ...buyer, email });
    } finally {
      await deleteUsers([buyer.id]);
    }
  },
  eventIds: async ({}, use) => {
    const ids: string[] = [];
    try {
      await use(ids);
    } finally {
      if (ids.length) await db.delete(stripeEvents).where(inArray(stripeEvents.id, ids));
    }
  },
});

test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });

async function deliver(request: APIRequestContext, ids: string[], id: string, type: string, object: object) {
  ids.push(id);
  const payload = JSON.stringify({ id, type, object: 'event', livemode: false, data: { object } });
  const response = await request.post('/api/stripe/webhook', {
    data: payload,
    headers: { 'stripe-signature': stripeSignature(payload), 'content-type': 'application/json' },
  });
  expect(response.status(), `Webhook accepted ${type}`).toBe(200);
}

async function subscriptionStatus(page: Page) {
  return JSON.parse((await browserGet(page, '/api/subscriptions/status')).body);
}

const fakeStripe = (request: APIRequestContext, port: string | undefined, path: string, method = 'GET') =>
  request.fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: 'Bearer sk_test_pagespace_e2e' },
  });

async function signInForBilling(page: Page, buyer: ImagoUser, path: string) {
  if (path.startsWith('/settings/')) {
    // The magic-link allowlist has no /settings; classic's pages are on its own server.
    await signIn(page, buyer, `/dashboard/${buyer.homeDriveId}`);
    await page.goto(path);
  } else {
    await signIn(page, buyer, path);
  }
  const consent = page.getByRole('button', { name: 'Reject optional', exact: true });
  if (await consent.isVisible()) await consent.click();
}

function assertLocalBilling(baseURL: string | undefined) {
  const hostname = baseURL && new URL(baseURL).hostname;
  expect(['localhost', '127.0.0.1', '[::1]'].includes(hostname ?? ''), 'billing tests require a local application').toBe(true);
  const stripePort = process.env.STRIPE_TEST_API_PORT;
  expect(stripePort, 'Start web with the Playwright Stripe stand-in configured').toBeTruthy();
  return stripePort;
}

async function saveBillingAddress(page: Page, city: string) {
  const status = await page.evaluate(async billingCity => {
    const csrf = await fetch('/api/auth/csrf');
    const { csrfToken } = await csrf.json();
    const response = await fetch('/api/stripe/billing-address', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
      body: JSON.stringify({ address: { line1: '123 Test Street', city: billingCity, country: 'US' } }),
    });
    return response.status;
  }, city);
  expect(status, 'Billing address saved').toBe(200);
}

for (const { surface, accountPath, origin } of [
  { surface: 'Classic', accountPath: '/settings', origin: CLASSIC_ORIGIN },
  { surface: 'Imago', accountPath: imagoAccountPath(), origin: IMAGO_ORIGIN },
]) test.describe(surface, () => {
  // Only the classic server still answers /settings itself (IMX-4.1).
  test.use({ baseURL: origin });
  const planPath = `${accountPath}/plan`;
  const usagePath = `${accountPath}/usage`;
  // Stripe sends both back to Imago, a checkout that classic started included.
  const planReturnPath = imagoAccountPath('plan');
  const usageReturnPath = imagoAccountPath('usage');

  test(`${surface} stays signed in through a Free-to-Pro purchase and can cancel and resume renewal`, async ({ baseURL, buyer, eventIds, page, request }) => {
    test.setTimeout(90_000);
    const stripePort = assertLocalBilling(baseURL);
    await page.route('https://js.stripe.com/**', route => route.fulfill({
      contentType: 'application/javascript',
      body: stripeBrowserScript,
    }));

    await signInForBilling(page, buyer, planPath);
    expect(await subscriptionStatus(page)).toMatchObject({ subscriptionTier: 'free' });

    let signInRedirects = 0;
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame() && new URL(frame.url()).pathname.startsWith('/auth/')) {
        signInRedirects += 1;
      }
    });

    if (surface === 'Imago') {
      // Exercise the other customer writer, then upgrade using the same Stripe customer.
      const before = JSON.parse((await browserGet(page, '/api/stripe/billing-address')).body);
      expect(before.email === buyer.email && before.name === buyer.name, 'billing profile uses decrypted fallback fields').toBe(true);
      await saveBillingAddress(page, 'Test City');
      const { stripeCustomerId: originalCustomer } = await subscriptionStatus(page);
      expect(Boolean(originalCustomer), 'saving an address creates a customer').toBe(true);
      await saveBillingAddress(page, 'New Test City');
      const updated = JSON.parse((await browserGet(page, '/api/stripe/billing-address')).body);
      expect(updated.address.city).toBe('New Test City');
      const { stripeCustomerId: updatedCustomer } = await subscriptionStatus(page);
      expect(updatedCustomer === originalCustomer, 'address update reuses the customer').toBe(true);
    }

    const customerCreated = page.waitForResponse(response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/stripe/customer'
    );
    const created = page.waitForResponse(response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/stripe/create-subscription'
    ).catch(() => null);
    await page.getByRole('button', { name: /^Upgrade to Pro(?: Plan)?$/ }).click();
    const customer = await customerCreated;
    expect(customer.status(), 'Stripe customer setup succeeded').toBe(200);
    const customerData = await customer.json();
    expect(customerData.created).toBe(surface === 'Classic');
    expect(customerData.customer.email === buyer.email, 'Stripe customer has the decrypted email').toBe(true);
    expect(customerData.customer.name === buyer.name, 'Stripe customer has the decrypted name').toBe(true);

    const checkout = await created;
    expect(checkout?.status(), 'Subscription checkout succeeded').toBe(200);
    if (!checkout) throw new Error('No checkout response');
    const { subscriptionId, clientSecret } = await checkout.json();

    const stripeResponse = await fakeStripe(request, stripePort, `/v1/subscriptions/${subscriptionId}`);
    expect(stripeResponse.status(), 'Stripe subscription exists').toBe(200);
    const subscription = await stripeResponse.json();
    const [item] = subscription.items.data;
    expect(subscription.status).toBe('incomplete');
    expect(subscription.metadata.userId === buyer.id, 'subscription belongs to the buyer').toBe(true);
    expect(subscription.customer === customerData.customer.id, 'subscription reuses the customer').toBe(true);
    await deliver(request, eventIds, `evt_created_${subscriptionId}`, 'customer.subscription.created', subscription);
    expect(await subscriptionStatus(page)).toMatchObject({ subscriptionTier: 'free' });

    const returnUrl = new URL(`${planPath}?checkout=pending`, page.url()).href;
    const challengeUrl = 'https://hooks.stripe.com/e2e/authorize';
    let providerReturnUrl = '';
    if (surface === 'Imago') {
      await page.route(challengeUrl, route => route.fulfill({
        contentType: 'text/html',
        body: '<h1>Test payment verification</h1>',
      }));
    }
    const activateAndFund = async () => {
      const activated = await fakeStripe(request, stripePort, `/__e2e__/subscriptions/${subscriptionId}/activate`, 'POST');
      expect(activated.status(), 'Payment activates the Stripe subscription').toBe(200);
      await deliver(request, eventIds, `evt_activated_${subscriptionId}`, 'customer.subscription.updated', await activated.json());
      const amount = tierListPriceCents('pro');
      const invoice = {
        id: subscription.latest_invoice.id,
        object: 'invoice',
        customer: subscription.customer,
        amount_paid: amount,
        subtotal: amount,
        currency: 'usd',
        created: item.current_period_start,
        billing_reason: 'subscription_create',
        parent: { subscription_details: { subscription: subscriptionId } },
        lines: { has_more: false, data: [{
          amount,
          discount_amounts: [],
          quantity: 1,
          parent: { subscription_item_details: { subscription_item: item.id } },
          pricing: { price_details: { price: item.price.id }, unit_amount_decimal: String(amount) },
          period: { start: item.current_period_start, end: item.current_period_end },
        }] },
      };
      const eventId = `evt_paid_${subscriptionId}`;
      await deliver(request, eventIds, eventId, 'invoice.paid', invoice);
      await deliver(request, eventIds, eventId, 'invoice.paid', invoice);
    };
    let abandoned = 0;
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/stripe/cancel-checkout') abandoned += 1;
    });
    await page.route('https://api.stripe.com/v1/payment_intents/confirm', async route => {
      const confirmation = route.request().postDataJSON();
      expect(confirmation.clientSecret === clientSecret, 'confirms the checkout client secret').toBe(true);
      providerReturnUrl = confirmation.returnUrl;
      const stripeReturn = new URL(providerReturnUrl);
      expect(stripeReturn.origin).toBe(new URL(returnUrl).origin);
      expect(stripeReturn.pathname).toBe('/api/stripe/return');
      expect(Object.fromEntries(stripeReturn.searchParams)).toEqual({
        surface: surface.toLowerCase(), flow: 'plan', result: 'success',
      });
      if (surface === 'Classic') await activateAndFund();
      await route.fulfill({
        headers: { 'access-control-allow-origin': '*' },
        json: surface === 'Imago' ? { challengeUrl } : { paymentIntent: { status: 'succeeded' } },
      });
    });

    await page.getByRole('button', { name: 'Subscribe to Pro', exact: true }).click();
    if (surface === 'Imago') {
      await expect(page.getByRole('heading', { name: 'Test payment verification' })).toBeVisible();
      expect(abandoned, 'payment verification does not trigger checkout cleanup').toBe(0);
      await activateAndFund();
      await page.evaluate((url: string) => { window.location.assign(url); }, providerReturnUrl);
    }
    await expect(page).toHaveURL(returnUrl, { timeout: 25_000 });
    await expect(page.getByText(/A plan change appears after payment is confirmed/)).toBeVisible();
    expect(await subscriptionStatus(page)).toMatchObject({ subscriptionTier: 'pro', billingProvider: 'stripe' });
    await expect(page.getByRole('button', { name: /^Downgrade to Free/ })).toBeVisible();
    const grants = await db.select({
      entryType: creditLedger.entryType,
      paidCents: creditLedger.paidCents,
      amountCents: creditLedger.amountCents,
    }).from(creditLedger).where(eq(creditLedger.stripeRef, subscription.latest_invoice.id));
    expect(grants).toEqual([{
      entryType: 'monthly_grant',
      paidCents: tierListPriceCents('pro'),
      amountCents: tierAllowanceCents('pro'),
    }]);

    await page.reload();
    await page.getByRole('button', { name: /^Downgrade to Free/ }).click();
    await page.getByRole('button', { name: 'Confirm Downgrade' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    expect(await subscriptionStatus(page)).toMatchObject({
      subscriptionTier: 'pro', subscription: { cancelAtPeriodEnd: true },
    });

    await page.goto(`${accountPath}/billing`);
    const reactivated = page.waitForResponse(response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/stripe/reactivate-subscription'
    );
    await page.getByRole('button', { name: 'Keep Current Plan' }).click();
    expect((await reactivated).status(), 'Stripe renewal was reactivated').toBe(200);
    await expect(page.getByRole('button', { name: /Keep Current Plan|Reactivating/ })).toBeHidden();
    expect(await subscriptionStatus(page)).toMatchObject({
      subscriptionTier: 'pro', subscription: { cancelAtPeriodEnd: false },
    });
    expect(signInRedirects).toBe(0);
  });

  test(`${surface} buys extra credits and credits the wallet once payment clears`, async ({ baseURL, buyer, eventIds, page, request }) => {
    test.setTimeout(90_000);
    const stripePort = assertLocalBilling(baseURL);
    await signInForBilling(page, buyer, usagePath);
    const topupBalance = async () => (await getBalance(buyer.id))?.topupRemainingCents ?? 0;
    const before = await topupBalance();
    const pack = CREDIT_PACKS.pack_10;
    const custom = surface === 'Imago';
    const paidCents = custom ? centsFromDollars(12) : creditPackPriceCents(pack);

    // The external Checkout page is a test double. Its session comes from the real API.
    await page.route('https://checkout.stripe.com/c/pay/**', async route => {
      await route.fulfill({ contentType: 'text/html', body: '<h1>Test Stripe Checkout</h1>' });
    });
    const checkoutCreated = page.waitForResponse(response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/stripe/create-credit-topup'
    );
    await page.getByRole('button', { name: 'Buy credits', exact: true }).first().click();
    if (custom) {
      await page.getByPlaceholder('25', { exact: true }).fill('12');
      await page.getByRole('button', { name: 'Add', exact: true }).click();
    } else {
      await page.getByRole('menuitem', { name: new RegExp(pack.label) }).click();
    }
    const checkout = await checkoutCreated;
    expect(checkout.status(), 'Extra-credit checkout created').toBe(200);
    await expect(page.getByRole('heading', { name: 'Test Stripe Checkout' })).toBeVisible();
    // Chromium drops the fetch response body when Checkout replaces the application document.
    const sessionId = new URL(page.url()).pathname.split('/').pop();
    if (!sessionId) throw new Error('Stripe Checkout did not include a session ID');
    const stripeResponse = await fakeStripe(request, stripePort, `/v1/checkout/sessions/${sessionId}`);
    expect(stripeResponse.status(), 'Stripe received the checkout session').toBe(200);
    const session = await stripeResponse.json();
    expect(session.amount_total).toBe(paidCents);
    expect(session.currency).toBe('usd');
    expect(session.metadata.packId).toBe(custom ? 'custom' : pack.id);
    expect(session.metadata.userId === buyer.id, 'checkout belongs to the buyer').toBe(true);
    for (const [address, result] of [[session.cancel_url, 'canceled'], [session.success_url, 'success']]) {
      const stripeReturn = new URL(address);
      expect(stripeReturn.origin).toBe(new URL(usagePath, baseURL).origin);
      expect(stripeReturn.pathname).toBe('/api/stripe/return');
      expect(Object.fromEntries(stripeReturn.searchParams)).toEqual({
        surface: surface.toLowerCase(), flow: 'credits', result,
      });
    }

    await deliver(request, eventIds, `evt_unpaid_${sessionId}`, 'checkout.session.completed', session);
    expect(await topupBalance()).toBe(before);
    const paid = { ...session, payment_status: 'paid' };
    const paidEventId = `evt_paid_${sessionId}`;
    const paidEventType = custom ? 'checkout.session.async_payment_succeeded' : 'checkout.session.completed';
    if (custom) {
      // The outgoing handler acknowledged this event as unhandled. Resend it through
      // the new handler without touching that marker, including on a second replay.
      await db.insert(stripeEvents).values({ id: paidEventId, type: paidEventType, processedAt: new Date() });
    }
    await deliver(request, eventIds, paidEventId, paidEventType, paid);
    await deliver(request, eventIds, paidEventId, paidEventType, paid);
    await deliver(request, eventIds, `evt_redelivered_${sessionId}`, 'checkout.session.completed', paid);
    expect(await topupBalance()).toBe(before + paidCents);
    const purchases = await db.select({ amount: creditLedger.amountCents }).from(creditLedger)
      .where(eq(creditLedger.stripeRef, sessionId));
    expect(purchases).toEqual([{ amount: paidCents }]);

    // The hosted page initiates the navigation, just as Stripe does after payment.
    await page.evaluate((returnUrl: string) => { window.location.assign(returnUrl); }, session.success_url);
    await expect(page).toHaveURL(new URL(`${usageReturnPath}?credits=pending`, baseURL).href);
    await expect(page.getByText(/Credits appear after payment is confirmed/)).toBeVisible();
    const visibleBalance = JSON.parse((await browserGet(page, '/api/credits')).body);
    expect(visibleBalance).toMatchObject({ subscriptionTier: 'free', topup: { remaining: before + paidCents } });
  });

  test(`${surface} shows failed and unverified Stripe returns without claiming payment success`, async ({ baseURL, buyer, page }) => {
    test.setTimeout(60_000);
    assertLocalBilling(baseURL);
    await signInForBilling(page, buyer, planPath);
    const providerPage = 'https://hooks.stripe.com/e2e/return-state';
    await page.route(providerPage, route => route.fulfill({
      contentType: 'text/html', body: '<h1>Test Stripe return</h1>',
    }));
    const topupBefore = (await getBalance(buyer.id))?.topupRemainingCents ?? 0;

    for (const { flow, path, query } of [
      { flow: 'plan', path: planReturnPath, query: 'checkout' },
      { flow: 'credits', path: usageReturnPath, query: 'credits' },
    ]) {
      for (const state of ['failed', 'pending']) {
        const returnUrl = new URL('/api/stripe/return', baseURL);
        returnUrl.search = new URLSearchParams({
          surface: surface.toLowerCase(), flow, result: 'success',
          // Even a purported provider success is only a hint until the app has a grant.
          redirect_status: state === 'failed' ? 'failed' : 'succeeded',
        }).toString();
        await page.goto(providerPage);
        await page.evaluate(url => { window.location.assign(url); }, returnUrl.href);
        await expect(page).toHaveURL(new URL(`${path}?${query}=${state}`, baseURL).href);
        await expect(page.getByText(state === 'failed' ? /Payment wasn.t confirmed/ : /after payment is confirmed/)).toBeVisible();
        await expect(page.getByText(/subscription has been updated successfully|checkout complete|credits added/i)).toBeHidden();
      }
    }

    expect(await subscriptionStatus(page)).toMatchObject({ subscriptionTier: 'free' });
    const balance = JSON.parse((await browserGet(page, '/api/credits')).body);
    expect(balance.topup.remaining).toBe(topupBefore);
  });
});

// Stripe's frames do not load in a document served with COEP, and a move inside Imago keeps the
// document it started from, so Upgrade has to load the plan page afresh.
test('Imago opens the card form in a document that allows Stripe frames, when the plan page was reached from inside Imago', async ({ browser, buyer }) => {
  assertLocalBilling(IMAGO_ORIGIN);
  const context = await browser.newContext({ baseURL: IMAGO_ORIGIN, serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await page.route('https://js.stripe.com/**', route => route.fulfill({
      contentType: 'application/javascript',
      body: stripeBrowserScript,
    }));
    const isolation: (string | undefined)[] = [];
    page.on('response', response => {
      if (response.request().isNavigationRequest() && new URL(response.url()).pathname.startsWith(imagoAccountPath())) {
        isolation.push(response.headers()['cross-origin-embedder-policy']);
      }
    });
    await signInForBilling(page, buyer, imagoAccountPath());
    await hydrated(page);
    await page.getByRole('link', { name: /^Plan/ }).first().click();
    await page.waitForURL(pathnameIs(imagoAccountPath('plan')));
    await page.getByRole('button', { name: 'Upgrade to Pro', exact: true }).click();
    await expect(page.getByText('Test payment method')).toBeVisible();
    expect(isolation, 'the account page, then a fresh plan page without COEP').toEqual(['credentialless', undefined]);
    expect(new URL(page.url()).search, 'a reload does not start another checkout').toBe('');
  } finally {
    await context.close();
  }
});
