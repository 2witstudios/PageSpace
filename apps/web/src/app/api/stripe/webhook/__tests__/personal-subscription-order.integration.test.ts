// @vitest-environment node
/**
 * The Stripe webhook's PERSONAL subscription path against a real Postgres and an in-memory
 * Stripe (issue #2992): signed events through the real POST handler, in every order Stripe
 * may deliver them. The mirror row and users.subscriptionTier must follow what Stripe holds
 * now, never the event's snapshot.
 *
 * Requires DATABASE_URL → a migrated Postgres (requireDb). Never reaches Stripe's network:
 * the one read the handler makes is replaced, and the key is a placeholder.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import StripeSdk from 'stripe';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { appStoreSubscriptions } from '@pagespace/db/schema/app-store';
import { stripeEvents, subscriptions } from '@pagespace/db/schema/subscriptions';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { APPLE_PRO_MONTHLY } from '@pagespace/lib/billing/apple/apple-products';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { stripe } from '@/lib/stripe';
import { stripeConfig } from '@/lib/stripe-config';
import { POST } from '../route';

const SECRET = 'whsec_personal_order_local_fixture';
const signer = new StripeSdk('sk_test_signer_only_no_network');
const PRO = stripeConfig.priceIds.pro;
const PERIOD = { current_period_start: 1_800_000_000, current_period_end: 1_802_592_000 };

interface FakeSubscription {
  id: string;
  object: 'subscription';
  customer: string;
  status: string;
  metadata: Record<string, string>;
  schedule: string | null;
  cancel_at_period_end: boolean;
  items: { has_more: boolean; data: Array<{ id: string; price: { id: string }; quantity: number } & typeof PERIOD> };
}

/** What Stripe holds now, by subscription id. */
const live = new Map<string, FakeSubscription>();
const retrieve = vi.fn<(id: string) => Promise<FakeSubscription>>();
const readLive = async (id: string) => {
  const found = live.get(id);
  if (!found) throw noSuchSubscription(id);
  return structuredClone(found);
};
const noSuchSubscription = (id: string) => new StripeSdk.errors.StripeInvalidRequestError({
  type: 'invalid_request_error', code: 'resource_missing', param: 'id', message: `No such subscription: '${id}'`,
});

const userIds: string[] = [];
const eventIds: string[] = [];

async function person(tier: 'free' | 'pro' = 'free') {
  const user = await factories.createUser({ stripeCustomerId: `cus_${createId()}`, subscriptionTier: tier });
  userIds.push(user.id);
  return { id: user.id, customer: user.stripeCustomerId! };
}

function subscribe(customer: string, over: Partial<FakeSubscription> = {}): FakeSubscription {
  const id = `sub_${createId()}`;
  const subscription: FakeSubscription = {
    id, object: 'subscription', customer, status: 'active', metadata: {}, schedule: null, cancel_at_period_end: false,
    items: { has_more: false, data: [{ id: `si_${id}`, price: { id: PRO }, quantity: 1, ...PERIOD }] },
    ...over,
  };
  live.set(subscription.id, subscription);
  return subscription;
}

type EventKind = 'created' | 'updated' | 'deleted';

/** A signed event holding the subscription as it is at THIS moment; deliver it whenever the test likes. */
function snapshot(kind: EventKind, subscription: FakeSubscription) {
  const id = `evt_${createId()}`;
  eventIds.push(id);
  const payload = JSON.stringify({
    id, object: 'event', type: `customer.subscription.${kind}`, livemode: false, api_version: '2026-02-25.clover',
    created: Math.floor(Date.now() / 1000), data: { object: subscription },
  });
  return { id, payload };
}

async function deliver({ payload }: { payload: string }): Promise<number> {
  const signature = signer.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const request = new Request('https://example.com/api/stripe/webhook', { method: 'POST', body: payload, headers: { 'stripe-signature': signature } });
  return (await POST(request as import('next/server').NextRequest)).status;
}

const tierOf = async (id: string) =>
  (await db.select({ tier: users.subscriptionTier }).from(users).where(eq(users.id, id)))[0].tier;
const rowOf = async (id: string) =>
  (await db.select().from(subscriptions).where(eq(subscriptions.stripeSubscriptionId, id)))[0];
const claimOf = async (id: string) =>
  (await db.select().from(stripeEvents).where(eq(stripeEvents.id, id)))[0];

/** Resolves once a database session is waiting for a lock taken on `users`. */
async function someoneWaitsForTheUserLock() {
  await vi.waitFor(async () => {
    const blocked = await db.execute(sql`
      select count(*)::int as n from pg_stat_activity
      where cardinality(pg_blocking_pids(pid)) > 0 and datname = current_database() and query ilike '%"users"%for no key update%'`);
    expect(Number(blocked.rows[0].n)).toBeGreaterThan(0);
  }, { timeout: 3_000 });
}

describe('personal subscription events in any order (real Postgres, in-memory Stripe)', { timeout: 20_000 }, () => {
  beforeAll(async () => {
    try {
      await db.select({ id: subscriptions.id }).from(subscriptions).limit(1);
    } catch (error) {
      requireDb('personal-subscription-order.integration.test.ts', error);
    }
  });

  beforeEach(() => {
    vi.stubEnv('DEPLOYMENT_MODE', 'cloud');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_no_network');
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', SECRET);
    retrieve.mockReset().mockImplementation(readLive);
    vi.spyOn(stripe.subscriptions, 'retrieve').mockImplementation(retrieve as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    live.clear();
  });

  afterAll(async () => {
    if (eventIds.length) await db.delete(stripeEvents).where(inArray(stripeEvents.id, eventIds));
    if (userIds.length) await db.delete(users).where(inArray(users.id, userIds));
  });

  it('given updated(active) arrives after deleted, should stay canceled and free', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    expect(await deliver(snapshot('created', subscription))).toBe(200);
    expect(await tierOf(buyer.id)).toBe('pro');
    const late = snapshot('updated', subscription);

    subscription.status = 'canceled';
    expect(await deliver(snapshot('deleted', subscription))).toBe(200);
    expect(await deliver(late)).toBe(200);

    expect((await rowOf(subscription.id)).status).toBe('canceled');
    expect(await tierOf(buyer.id)).toBe('free');
  });

  it('given a canceled row and a Stripe read that still says active, should stay canceled', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    // The deletion itself is proof enough, even while the read lags behind it.
    expect(await deliver(snapshot('deleted', subscription))).toBe(200);
    expect((await rowOf(subscription.id)).status).toBe('canceled');
    expect(await deliver(snapshot('updated', subscription))).toBe(200);
    expect((await rowOf(subscription.id)).status).toBe('canceled');
    expect(await tierOf(buyer.id)).toBe('free');
  });

  it('given deleted arrives after updated, should end canceled and free; and before any other event, should too', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    const created = snapshot('created', subscription);
    expect(await deliver(snapshot('updated', subscription))).toBe(200);
    expect(await tierOf(buyer.id)).toBe('pro');
    subscription.status = 'canceled';
    expect(await deliver(snapshot('deleted', subscription))).toBe(200);
    expect(await tierOf(buyer.id)).toBe('free');
    expect(await deliver(created)).toBe(200);
    expect((await rowOf(subscription.id)).status).toBe('canceled');
    expect(await tierOf(buyer.id)).toBe('free');
  });

  it('given an out-of-order snapshot of a live subscription, should mirror what Stripe holds now', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    const old = snapshot('updated', subscription);
    subscription.cancel_at_period_end = true;
    subscription.metadata = { type: 'gift_subscription' };
    subscription.items.data[0].current_period_end += 86_400;
    expect(await deliver(old)).toBe(200);
    expect(await rowOf(subscription.id)).toMatchObject({
      status: 'active', cancelAtPeriodEnd: true, gifted: true,
      currentPeriodEnd: new Date((PERIOD.current_period_end + 86_400) * 1000),
    });
  });

  it('given a redelivered event, should acknowledge it without reading Stripe or writing again', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    const event = snapshot('updated', subscription);
    expect(await deliver(event)).toBe(200);
    const row = await rowOf(subscription.id);
    const reads = retrieve.mock.calls.length;
    expect(await deliver(event)).toBe(200);
    expect(retrieve).toHaveBeenCalledTimes(reads);
    expect(await rowOf(subscription.id)).toEqual(row);
  });

  it('given two active subscriptions and one deleted, should keep the plan the other grants until it ends too', async () => {
    const buyer = await person();
    const first = subscribe(buyer.customer);
    const second = subscribe(buyer.customer);
    expect(await deliver(snapshot('created', first))).toBe(200);
    expect(await deliver(snapshot('created', second))).toBe(200);

    first.status = 'canceled';
    expect(await deliver(snapshot('deleted', first))).toBe(200);
    expect((await rowOf(first.id)).status).toBe('canceled');
    expect(await tierOf(buyer.id)).toBe('pro');

    // The change handler reads every row too: an unpaid second plan leaves nothing.
    second.status = 'past_due';
    expect(await deliver(snapshot('updated', second))).toBe(200);
    expect(await tierOf(buyer.id)).toBe('free');
  });

  it('given another active subscription, a change to an inactive one should not take the plan away', async () => {
    const buyer = await person();
    const paid = subscribe(buyer.customer);
    const abandoned = subscribe(buyer.customer, { status: 'incomplete' });
    expect(await deliver(snapshot('created', paid))).toBe(200);
    expect(await deliver(snapshot('created', abandoned))).toBe(200);
    expect(await tierOf(buyer.id)).toBe('pro');
  });

  it('given an App Store plan, should keep it when the Stripe subscription ends', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    expect(await deliver(snapshot('created', subscription))).toBe(200);
    await db.insert(appStoreSubscriptions).values({
      userId: buyer.id, originalTransactionId: createId(), latestTransactionId: createId(),
      productId: APPLE_PRO_MONTHLY.productId, status: 'active', environment: 'Production',
      currentPeriodStart: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
    });
    subscription.status = 'canceled';
    expect(await deliver(snapshot('deleted', subscription))).toBe(200);
    expect((await rowOf(subscription.id)).status).toBe('canceled');
    expect(await tierOf(buyer.id)).toBe('pro');
  });

  it.each(['updated', 'deleted'] as const)('given Stripe cannot be read on %s, should change nothing, release the event and apply it on redelivery', async (kind) => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    expect(await deliver(snapshot('created', subscription))).toBe(200);
    const before = await rowOf(subscription.id);
    subscription.status = kind === 'deleted' ? 'canceled' : 'past_due';
    const event = snapshot(kind, subscription);

    retrieve.mockRejectedValueOnce(new StripeSdk.errors.StripeConnectionError({ message: 'socket hang up', type: 'api_error' }));
    expect(await deliver(event)).toBe(500);
    expect(await claimOf(event.id)).toBeUndefined();
    expect(await rowOf(subscription.id)).toEqual(before);
    expect(await tierOf(buyer.id)).toBe('pro');

    expect(await deliver(event)).toBe(200);
    expect((await rowOf(subscription.id)).status).toBe(subscription.status);
    expect(await tierOf(buyer.id)).toBe('free');
  });

  it('given Stripe never answers, should give up at its deadline and let Stripe redeliver', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    const event = snapshot('updated', subscription);
    retrieve.mockImplementationOnce(() => new Promise(() => {}));
    expect(await deliver(event)).toBe(500);
    expect(await claimOf(event.id)).toBeUndefined();
    // The user row is free again, and the redelivery applies.
    expect(await deliver(event)).toBe(200);
    expect(await tierOf(buyer.id)).toBe('pro');
  });

  it.each(['created', 'updated'] as const)('given Stripe has no such subscription on %s, should log it, acknowledge and leave the active row and paid tier untouched', async (kind) => {
    const buyer = await person();
    const known = subscribe(buyer.customer);
    expect(await deliver(snapshot('created', known))).toBe(200);
    const before = await rowOf(known.id);
    const unknown = subscribe(buyer.customer);
    live.clear();
    const errorLog = vi.spyOn(loggers.api, 'error');
    const event = snapshot(kind, known);
    expect(await deliver(event)).toBe(200);
    expect((await claimOf(event.id)).processedAt).not.toBeNull();
    expect(errorLog).toHaveBeenCalledWith('Stripe has no such subscription', undefined, expect.objectContaining({ subscriptionId: known.id }));
    expect(await rowOf(known.id)).toEqual(before);
    expect(await deliver(snapshot(kind, unknown))).toBe(200);
    expect(await rowOf(unknown.id)).toBeUndefined();
    expect(await tierOf(buyer.id)).toBe('pro');
  });

  it('given Stripe has no such subscription on deleted, should cancel the row, and a later change event should leave it canceled', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    expect(await deliver(snapshot('created', subscription))).toBe(200);
    live.clear();
    for (const kind of ['deleted', 'updated', 'deleted'] as const) {
      expect(await deliver(snapshot(kind, subscription))).toBe(200);
      expect((await rowOf(subscription.id)).status).toBe('canceled');
      expect(await tierOf(buyer.id)).toBe('free');
    }
  });

  it('given a deleted subscription Stripe no longer lists items for, should still cancel it', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    expect(await deliver(snapshot('created', subscription))).toBe(200);
    subscription.status = 'canceled';
    subscription.items.data = [];
    expect(await deliver(snapshot('deleted', subscription))).toBe(200);
    expect((await rowOf(subscription.id)).status).toBe('canceled');
    expect(await tierOf(buyer.id)).toBe('free');
  });

  it('given two concurrent events, should not let the older read overwrite the newer one', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer);
    expect(await deliver(snapshot('created', subscription))).toBe(200);
    retrieve.mockClear();

    // The first webhook has read "active" but not written it yet.
    let answer: (value: FakeSubscription) => void = () => {};
    const olderRead = structuredClone(subscription);
    retrieve.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const first = deliver(snapshot('updated', subscription));
    await vi.waitFor(() => expect(retrieve).toHaveBeenCalledTimes(1));

    subscription.status = 'canceled';
    const second = deliver(snapshot('updated', subscription));
    try {
      await someoneWaitsForTheUserLock();
      // The second one has not read Stripe: it reads only once the lock is its own.
      expect(retrieve).toHaveBeenCalledTimes(1);
      // Work that only references the person is not held up by the slow read.
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '250ms'`);
        await tx.insert(wallets).values({ userId: buyer.id });
      });
    } finally {
      answer(olderRead);
    }
    expect(await Promise.all([first, second])).toEqual([200, 200]);
    expect(retrieve).toHaveBeenCalledTimes(2);
    expect((await rowOf(subscription.id)).status).toBe('canceled');
    expect(await tierOf(buyer.id)).toBe('free');
  });

  it('given concurrent events for two subscriptions of one person, should derive the tier from both', async () => {
    const buyer = await person();
    const ending = subscribe(buyer.customer);
    const starting = subscribe(buyer.customer);
    expect(await deliver(snapshot('created', ending))).toBe(200);
    ending.status = 'canceled';
    expect(await Promise.all([
      deliver(snapshot('created', starting)),
      deliver(snapshot('deleted', ending)),
    ])).toEqual([200, 200]);
    expect((await rowOf(ending.id)).status).toBe('canceled');
    expect((await rowOf(starting.id)).status).toBe('active');
    expect(await tierOf(buyer.id)).toBe('pro');
  });

  it('should keep a pending plan change while its schedule is attached and clear it once released', async () => {
    const buyer = await person();
    const subscription = subscribe(buyer.customer, { schedule: 'sub_sched_1' });
    expect(await deliver(snapshot('created', subscription))).toBe(200);
    const scheduledChangeDate = new Date('2027-02-01T00:00:00Z');
    await db.update(subscriptions).set({ scheduledPriceId: 'price_next', scheduledChangeDate })
      .where(eq(subscriptions.stripeSubscriptionId, subscription.id));
    expect(await deliver(snapshot('updated', subscription))).toBe(200);
    expect(await rowOf(subscription.id)).toMatchObject({ stripeScheduleId: 'sub_sched_1', scheduledPriceId: 'price_next', scheduledChangeDate });
    subscription.schedule = null;
    expect(await deliver(snapshot('updated', subscription))).toBe(200);
    expect(await rowOf(subscription.id)).toMatchObject({ stripeScheduleId: null, scheduledPriceId: null, scheduledChangeDate: null });
  });
});
