import { NextRequest, NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq, and, isNull, lte } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { subscriptions, stripeEvents } from '@pagespace/db/schema/subscriptions';
import { stripe, Stripe, getPersonalTierFromPrice } from '@/lib/stripe';
import { personalSubscriptionItems, planPaidCentsFromInvoiceLines, tierFromInvoiceLines, toPersonalSubscriptionItems } from '@/lib/stripe/price-config';
import { completeInvoiceLines } from '@/lib/stripe/invoice-lines';
import type { SubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import { deriveTierFromSubscriptions } from '@pagespace/lib/billing/subscription-tier-sync';
import { combineTiers } from '@pagespace/lib/billing/apple/apple-core';
import { appleEntitledTier } from '@pagespace/lib/billing/apple/apple-entitlement';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { alertOperators } from '@/lib/observability/operator-alert';
import { resolveWebhookMetadataTierForControlPlane } from './control-plane-tier';
import { maskEmail } from '@pagespace/lib/audit/mask-email';
import { decryptUserRow, userEmailMatch } from '@pagespace/lib/auth/user-repository';
import { isAgentReservedEmail } from '@pagespace/lib/auth/agent/reserved-email';
import { classifyStripeEvent } from '@pagespace/lib/billing/credit-core';
import { applyStripeFunding } from '@pagespace/lib/billing/credit-funding';
import { getCreditPack } from '@pagespace/lib/billing/credit-pricing';
import { GIFT_SUBSCRIPTION_METADATA_TYPE } from '@pagespace/lib/billing/wallet-funding';
import { emitCreditsUpdated } from '@/lib/subscription/credit-balance';
import { sendSubscriptionReceiptEmail, sendTopupReceiptEmail } from '@/lib/billing/send-payment-receipt-email';
import { classifyDedupeOutcome, DEFAULT_LEASE_MS, type DedupeOutcome } from './dedupe';
import { invoiceSubscriptionId, routeInvoice, routeSubscription } from './dedicated-routing';
import { handleDedicatedSubscriptionEvent } from './dedicated-handlers';
import {
  orgForStripeCustomer,
  routeOrgInvoicePaid,
  routeOrgInvoicePaymentFailed,
  routeOrgSubscriptionEvent,
} from './org-handlers';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';

export async function POST(request: NextRequest) {
  try {
    // Get raw body for signature verification
    const payload = await request.text();
    const signature = request.headers.get('stripe-signature');

    if (!signature) {
      return NextResponse.json({ error: 'Missing signature' }, { status: 400 });
    }

    // Verify webhook signature
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
      loggers.api.error('STRIPE_WEBHOOK_SECRET environment variable is not set');
      return NextResponse.json({ error: 'Webhook configuration error' }, { status: 500 });
    }

    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(
        payload,
        signature,
        webhookSecret
      );
    } catch (err) {
      loggers.api.error('Webhook signature verification failed', err instanceof Error ? err : undefined);
      return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
    }

    // Idempotency: claim this event id BEFORE processing. onConflictDoNothing().returning()
    // distinguishes a TRUE duplicate (conflict → no row returned) from a transient DB fault
    // (throws) — so we never silently ack (200) an event we actually failed to record, which
    // would let Stripe drop the redelivery and permanently lose paid funding. The decision is
    // a pure function (classifyDedupeOutcome) so every outcome is unit-tested without a DB.
    const now = new Date();
    let outcome: DedupeOutcome;
    try {
      const insertedRows = await db
        .insert(stripeEvents)
        // createdAt is the lease anchor: written from the same clock the lease cutoff is read
        // against, never the column's session-local now() (a non-UTC session would age it by hours).
        .values({ id: event.id, type: event.type, createdAt: now })
        .onConflictDoNothing({ target: stripeEvents.id })
        .returning({ id: stripeEvents.id });

      let existingProcessedAt: Date | null | undefined;
      let existingClaimedAt: Date | null | undefined;
      if (insertedRows.length === 0) {
        // Lost the race / redelivery: inspect the prior row. processedAt is null until
        // processing completes; createdAt is the lease anchor (when the id was claimed).
        const existing = await db
          .select({
            processedAt: stripeEvents.processedAt,
            createdAt: stripeEvents.createdAt,
          })
          .from(stripeEvents)
          .where(eq(stripeEvents.id, event.id))
          .limit(1);
        existingProcessedAt = existing[0]?.processedAt ?? null;
        existingClaimedAt = existing[0]?.createdAt ?? null;
      }

      outcome = classifyDedupeOutcome({
        inserted: insertedRows.length > 0,
        existingProcessedAt,
        existingClaimedAt,
        now,
      });

      if (outcome === 'reclaim') {
        // Atomic takeover of an abandoned marker (worker died after claiming but before
        // finishing). The WHERE guard — still unprocessed AND claimed before the lease
        // cutoff — lets exactly one concurrent redelivery win; it re-leases the row
        // (createdAt = now) and reprocesses. Losers match zero rows and fall back to retry.
        // The `lte` cutoff mirrors classifyDedupeOutcome's `age >= leaseMs` boundary exactly.
        const leaseCutoff = new Date(now.getTime() - DEFAULT_LEASE_MS);
        const reclaimed = await db
          .update(stripeEvents)
          .set({ createdAt: now, error: null })
          .where(
            and(
              eq(stripeEvents.id, event.id),
              isNull(stripeEvents.processedAt),
              lte(stripeEvents.createdAt, leaseCutoff)
            )
          )
          .returning({ id: stripeEvents.id });
        if (reclaimed.length > 0) {
          loggers.api.warn('Reclaimed abandoned Stripe event marker; reprocessing', {
            eventId: event.id,
          });
          outcome = 'process';
        } else {
          // Another delivery reclaimed it first, or it just finished — let Stripe redeliver.
          outcome = 'retry';
        }
      }
    } catch (insertError) {
      // A genuine DB fault (pool timeout, connection drop) — never a duplicate, since
      // onConflictDoNothing absorbs the unique violation. Force Stripe to redeliver.
      loggers.api.error(
        'Stripe webhook idempotency insert failed',
        insertError instanceof Error ? insertError : undefined,
        { eventId: event.id }
      );
      outcome = classifyDedupeOutcome({ inserted: false, error: insertError });
    }

    if (outcome === 'duplicate-ack') {
      if (event.type === 'checkout.session.async_payment_succeeded' && classifyStripeEvent(event).kind === 'topup') {
        // An older release could acknowledge this event without funding it. The checkout
        // ledger's unique session key allows a signed resend to recover the missing grant.
        await fundCreditCheckout(event);
      } else {
        loggers.api.info('Event already processed', { eventId: event.id });
      }
      return NextResponse.json({ received: true }, { status: 200 });
    }
    if (outcome === 'retry') {
      // Either a transient insert failure, or a prior attempt that claimed the id but has
      // not finished (in flight or failed mid-way). 500 so Stripe redelivers instead of
      // dropping funding. Funding is idempotent on creditLedger.stripeRef, so reprocessing
      // credits the balance exactly once.
      loggers.api.warn('Stripe webhook signaling retry (insert fault or unfinished prior attempt)', {
        eventId: event.id,
      });
      return NextResponse.json({ error: 'Event not yet processed' }, { status: 500 });
    }
    // outcome === 'process' — first recording of this event; handle it below.

    // Process the event
    try {
      switch (event.type) {
        case 'customer.subscription.created':
        case 'customer.subscription.updated': {
          // FORKED ON `metadata.kind`. A dedicated-hosting subscription must never
          // reach `handleSubscriptionChange`, which would derive an account tier of
          // `free` from its unmapped price and write it over a paying customer's
          // tier — permanently, because the reconcile cron then reads that entitled
          // unmapped row as `indeterminate` and refuses to repair it. See
          // `dedicated-routing.ts` for why an absent or unrecognised kind still
          // takes the path below.
          const subscription = event.data.object as Stripe.Subscription;
          if (routeSubscription(subscription, event.id) === 'published_app_dedicated') {
            // RETRYABLE, through the same marker-deleting wrapper the funding
            // paths use. Without it a throwing hosting event is still marked
            // processed, so Stripe's redelivery classifies as a duplicate and is
            // acked — and an app that had just been set `dedicated` would stay
            // that way forever with no paying subscription behind it and nothing
            // left to repair it. The handler is idempotent (an upsert plus a tier
            // write guarded on the tier it planned against), so reprocessing is
            // safe.
            await withFundingRetry(event.id, () =>
              handleDedicatedSubscriptionEvent(subscription, event.id, event.created),
            );
            break;
          }
          // ORG BEFORE PERSON (SEAT-7): an org customer's subscription is mirrored onto
          // org_subscriptions and never reaches the personal tier handler; an org-tagged
          // one on no org's customer is logged and applied nowhere (org-handlers.ts).
          // Retryable, the owner lookup included: a throw outside the wrapper would mark
          // the event processed and lose it.
          if (await withFundingRetry(event.id, () => routeOrgSubscriptionEvent(subscription, event.id))) break;
          await withFundingRetry(event.id, () => handleSubscriptionChange(subscription));
          break;
        }

        case 'customer.subscription.deleted': {
          // Same fork. A cancelled hosting subscription downgrades ONE APP back to
          // metered; it says nothing about the account's plan, and running it
          // through `handleSubscriptionDeleted` would set the customer's tier to
          // `free` because a hosting subscription ended.
          const subscription = event.data.object as Stripe.Subscription;
          if (routeSubscription(subscription, event.id) === 'published_app_dedicated') {
            // Retryable for the same reason as the created/updated fork above, and
            // more urgently: this is the event that takes an app OFF the dedicated
            // tier, so losing it to a duplicate-ack leaves an always-on machine
            // running for a customer who has stopped paying.
            await withFundingRetry(event.id, () =>
              handleDedicatedSubscriptionEvent(subscription, event.id, event.created),
            );
            break;
          }
          // Same org fork: an org subscription ending lapses the ORG (SEAT-9) and never
          // sets a person's tier to free.
          if (await withFundingRetry(event.id, () => routeOrgSubscriptionEvent(subscription, event.id))) break;
          await withFundingRetry(event.id, () => handleSubscriptionDeleted(subscription));
          break;
        }

        case 'checkout.session.completed':
        case 'checkout.session.async_payment_succeeded': {
          // Whole path is retryable: a transient failure in EITHER the handler or
          // funding clears the idempotency marker so Stripe redelivers (see below).
          await withFundingRetry(event.id, async () => {
            if (event.type === 'checkout.session.completed') await handleCheckoutCompleted(event.data.object);
            await fundCreditCheckout(event);
          });
          break;
        }

        case 'invoice.payment_failed': {
          const invoice = event.data.object as Stripe.Invoice;
          if (routeInvoice(invoice, event.id) === 'published_app_dedicated') {
            // Logged and left to Stripe's dunning. The app is NOT downgraded on a
            // failed payment: Stripe retries for days, and taking an always-on app
            // to scale-to-zero over a card that will probably work on the next
            // attempt is an outage caused by a temporary decline. Entitlement ends
            // when the subscription's STATUS ends (`canceled` / `unpaid`), which
            // arrives as a subscription event and is handled there.
            loggers.api.info('Dedicated hosting invoice payment failed; awaiting Stripe dunning', {
              eventId: event.id,
              invoiceId: invoice.id,
              stripeSubscriptionId: invoiceSubscriptionId(invoice),
            });
            break;
          }
          // An org's failed payment mirrors its subscription: past_due lapses the org at
          // once (SEAT-9) and Owner and Admins see the reactivate banner.
          if (await withFundingRetry(event.id, () => routeOrgInvoicePaymentFailed(invoice, event.id))) break;
          await handlePaymentFailed(invoice);
          break;
        }

        case 'invoice.paid': {
          let invoice = event.data.object as Stripe.Invoice;
          // FORKED BEFORE FUNDING, and this fork is as load-bearing as the
          // subscription one. `applyStripeFunding` refills the customer's monthly
          // AI-credit bucket on recognized personal subscription invoices. Hosting
          // invoices also bypass personal payment-state updates and receipt handling.
          if (routeInvoice(invoice, event.id) === 'published_app_dedicated') {
            loggers.api.info('Dedicated hosting invoice paid', {
              eventId: event.id,
              invoiceId: invoice.id,
              stripeSubscriptionId: invoiceSubscriptionId(invoice),
              amountPaid: invoice.amount_paid,
            });
            break;
          }
          // ORG BEFORE PERSON (SEAT-7, MON-3): an org customer's invoice refills that
          // org's pool and never the personal path; an org-tagged invoice on no org's
          // customer funds nobody. A person's invoice (no org customer) never reaches the
          // org path, so it can never fund an org pool. Once per invoice (ledger
          // stripeRef); a failure rethrows so Stripe redelivers.
          const fundedOrg = await withFundingRetry(event.id, async () => {
            // Stripe embeds only the first page. Resolve identity and funding from
            // the complete invoice; a failed page fetch must release the event claim.
            invoice = await completeInvoiceLines(invoice);
            if (await routeOrgInvoicePaid(invoice, event.id)) return true;
            await handleInvoicePaid(invoice);
            // Grant the monthly credit on each renewal. The grant is sized from what
            // this invoice actually PAID (invoice.amount_paid × the tier's included-
            // credit ratio, Spec MON-2) — a promo, a proration,
            // or a price change flows through with no table edit, and a $0 invoice
            // grants nothing. The funding shell reads amount_paid off the event; the
            // ledger row records it as paidCents. Derive the tier from the PAID invoice
            // line so a refill that races ahead of the subscription webhook still
            // applies the correct (paid) tier's ratio. Replays are dedupe'd twice: the
            // stripe_events marker above short-circuits a redelivered event, and the
            // ledger's stripeRef unique index makes the grant itself exactly-once.
            // Storage add-on lines on the same invoice never size the AI-credit grant.
            await applyStripeFunding(
              { ...event, data: { ...event.data, object: invoice } },
              {
                tier: tierFromInvoice(invoice),
                planPaidCents: planPaidCentsFromInvoiceLines(invoice.lines?.data ?? [], invoice.amount_paid),
              },
            );
            return false;
          });
          if (fundedOrg) break;
          // Push the refilled balance to the user's open tabs, and send a payment
          // receipt. Both best-effort, post-commit — a receipt-send failure must
          // never affect funding that already succeeded (see
          // sendSubscriptionReceiptEmail's own try/catch) or force a Stripe retry.
          // Skipped for $0 invoices (proration/trial) — nothing to receipt.
          // The lookup itself is also wrapped: it runs AFTER funding already
          // committed, so letting it escape to the outer catch would mark the event
          // processedAt/error and make a Stripe redelivery classify as duplicate-ack,
          // permanently skipping the receipt with no retry path.
          try {
            const customerId = invoice.customer as string | null;
            if (customerId) {
              const refilled = await db
                .select({ id: users.id, name: users.name, email: users.email })
                .from(users)
                .where(eq(users.stripeCustomerId, customerId))
                .limit(1);
              if (refilled[0]) {
                void emitCreditsUpdated(refilled[0].id);
                if (invoice.amount_paid > 0) {
                  const { email, name } = await decryptUserRow(refilled[0]);
                  void sendSubscriptionReceiptEmail({
                    invoice,
                    email,
                    userName: name,
                    eventId: event.id,
                  });
                }
              }
            }
          } catch (error) {
            loggers.api.warn('Could not look up refilled user for subscription receipt', {
              eventId: event.id,
              ...errorLogFields(error),
            });
          }
          break;
        }

        default:
          loggers.api.info('Unhandled webhook event type', { eventType: event.type, eventId: event.id });
      }

      // Mark event as processed successfully
      await db.update(stripeEvents)
        .set({ processedAt: new Date() })
        .where(eq(stripeEvents.id, event.id));

    } catch (processError) {
      loggers.api.error('Error processing webhook event', processError instanceof Error ? processError : undefined, { eventId: event.id });

      // Mark event as failed
      await db.update(stripeEvents)
        .set({
          error: processError instanceof Error ? processError.message : 'Unknown error',
          ...(!(processError instanceof ClaimNotReleasedError) && { processedAt: new Date() }),
        })
        .where(eq(stripeEvents.id, event.id));

      return NextResponse.json(
        { error: 'Event processing failed' },
        { status: 500 }
      );
    }

    return NextResponse.json({ received: true }, { status: 200 });

  } catch (error) {
    loggers.api.error('Webhook error', error instanceof Error ? error : undefined);
    return NextResponse.json(
      { error: 'Webhook processing failed' },
      { status: 500 }
    );
  }
}

/**
 * Run a funding-relevant event path with RETRYABLE failure semantics.
 *
 * The stripeEvents idempotency marker is committed BEFORE processing, so any error
 * in this path would otherwise be lost forever: Stripe's redelivery short-circuits
 * as "already processed" (the insert above conflicts and returns 200), and the local
 * backfill cron reconciles only usage rows, not Stripe funding. To keep paid credit
 * from vanishing on a transient DB error, we delete that marker on ANY failure and
 * rethrow — the webhook then returns 500 and Stripe redelivers, reprocessing the
 * whole path. Funding is idempotent on creditLedger.stripeRef, so the balance is
 * credited exactly once even though the event is processed twice.
 *
 * The cleanup must wrap the WHOLE path, not just the funding call: the pre-funding
 * handler also does DB I/O (handleInvoicePaid looks the user up; handleCheckoutCompleted
 * links the customer), and a transient failure there must be retryable too — otherwise
 * the event is marked processed and funding never runs on redelivery.
 *
 * Safe to reprocess: on these events the pre-funding handlers are log-only/idempotent
 * (handleInvoicePaid only logs; handleCheckoutCompleted's sole throwable is an
 * idempotent customer-link upsert, and acts only for mode 'subscription' — a credit-pack
 * top-up is mode 'payment'; its provisioning POST swallows its own errors).
 */
async function withFundingRetry<T>(eventId: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    try {
      await db.delete(stripeEvents).where(eq(stripeEvents.id, eventId));
    } catch (releaseError) {
      loggers.api.error('Could not release the Stripe event claim; its lease will expire instead', releaseError instanceof Error ? releaseError : undefined, { eventId });
      throw new ClaimNotReleasedError(err);
    }
    throw err;
  }
}

/**
 * A retryable path failed AND its claim could not be deleted. The claim must stay
 * unprocessed, so that a redelivery reclaims it once its lease expires; stamping it
 * processed would acknowledge the redelivery without running it.
 */
class ClaimNotReleasedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Unknown error', { cause });
    this.name = 'ClaimNotReleasedError';
  }
}

/**
 * Invoice price identity is authoritative even when the user cache still names a paid tier.
 * An absent or unrecognized price explicitly has no paid entitlement.
 */
function tierFromInvoice(invoice: Stripe.Invoice): SubscriptionTier {
  return tierFromInvoiceLines(invoice.lines?.data ?? []);
}

/**
 * How long the re-read below may take. It runs while the person's user row is locked, so
 * it stays under the app pool's 5 s lock_timeout: a webhook waiting behind one slow Stripe
 * read gets its turn instead of failing.
 */
const STRIPE_READ_DEADLINE_MS = 4_000;

/**
 * The subscription as Stripe holds it NOW, or null when Stripe says it does not exist.
 * Any other failure throws, so the event is redelivered; the event payload is never a
 * substitute. The deadline is our own timer because the client's `timeout` only counts
 * once the socket has connected.
 */
async function readSubscriptionNow(subscriptionId: string): Promise<Stripe.Subscription | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      stripe.subscriptions.retrieve(subscriptionId, {}, { timeout: STRIPE_READ_DEADLINE_MS, maxNetworkRetries: 0 }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Stripe did not return subscription ${subscriptionId} within ${STRIPE_READ_DEADLINE_MS} ms`)),
          STRIPE_READ_DEADLINE_MS,
        );
      }),
    ]);
  } catch (error) {
    if (error instanceof Stripe.errors.StripeError && error.code === 'resource_missing') return null;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The mirror columns Stripe owns, read off a live subscription. Throws when it has no plan item or period. */
function mirrorFieldsFrom(subscription: Stripe.Subscription) {
  // Validate subscription has items before accessing
  const firstItem = subscription.items?.data?.[0];
  if (!firstItem) {
    throw new Error(`Subscription ${subscription.id} has no items`);
  }

  // A personal subscription has exactly one plan item, plus at most one storage
  // add-on item. The empty identity marks an ambiguous/truncated collection in the
  // mirror so reconciliation cannot resurrect access from its first item.
  const shape = personalSubscriptionItems(
    toPersonalSubscriptionItems(subscription.items.data),
    subscription.items.has_more,
  );
  const planItem = shape
    ? subscription.items.data.find((item) => item.id === shape.planItem.id) ?? firstItem
    : firstItem;

  // Get period from the plan item (API version 2025-08-27 change)
  const { current_period_start: start, current_period_end: end } = planItem;
  const currentPeriodStart = new Date(start * 1000);
  const currentPeriodEnd = new Date(end * 1000);
  if (!start || !end || isNaN(currentPeriodStart.getTime()) || isNaN(currentPeriodEnd.getTime())) {
    loggers.api.error('Missing or invalid period dates for subscription (checked item-level)', undefined, {
      subscriptionId: subscription.id,
      itemId: planItem.id,
      start,
      end,
    });
    throw new Error(`Missing or invalid period dates for subscription ${subscription.id}`);
  }

  return {
    stripePriceId: shape ? shape.planItem.priceId : '',
    currentPeriodStart,
    currentPeriodEnd,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    gifted: subscription.metadata?.type === GIFT_SUBSCRIPTION_METADATA_TYPE,
    // Grace (blocks paid through period end) and the revision are app-owned: every
    // app-side change bumps the revision, so a Stripe-side change here can never make
    // the next app key collide.
    stripeStorageItemId: shape?.storageItem?.id ?? null,
    storageBlocks: shape?.storageItem?.quantity ?? 0,
  };
}

async function handleSubscriptionChange(subscription: Stripe.Subscription) {
  await mirrorPersonalSubscription(subscription, { ended: false });
}

async function handleSubscriptionDeleted(subscription: Stripe.Subscription) {
  await mirrorPersonalSubscription(subscription, { ended: true });
}

/**
 * Write one personal subscription's mirror row and the person's tier, whatever order
 * Stripe's events arrive in.
 *
 * The event only says WHICH subscription changed (and, for a deletion, that it is over).
 * Everything written comes from Stripe as it stands now, read AFTER taking the person's
 * row lock, so of two concurrent webhooks the later writer is also the later reader. A
 * canceled subscription never comes back in Stripe, so a canceled row stays canceled.
 *
 * Lock order, shared with reconciliation: user, then mirror. The mirror row is locked
 * before the read too, because the storage add-on route changes Stripe under that lock.
 * NO KEY UPDATE excludes every other tier writer without blocking inserts that merely
 * reference the user while Stripe answers.
 */
async function mirrorPersonalSubscription(event: Stripe.Subscription, { ended }: { ended: boolean }) {
  const subscriptionId = event.id;
  const customerId = event.customer as string;

  // Find user by stripe customer ID
  const user = await db.select()
    .from(users)
    .where(eq(users.stripeCustomerId, customerId))
    .limit(1);

  if (!user.length) {
    // Don't throw - the customer may just have been created (Stripe sends another event
    // when the subscription is updated), or the user is gone, or it is a test customer
    loggers.api.warn('User not found for customer ID, skipping subscription event', { customerId });
    return;
  }

  const userId = user[0].id;

  const subscriptionTier = await db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
    const [stored] = await tx.select({ status: subscriptions.status }).from(subscriptions)
      .where(eq(subscriptions.stripeSubscriptionId, subscriptionId)).for('update');

    const live = await readSubscriptionNow(subscriptionId);
    if (!live) {
      loggers.api.error('Stripe has no such subscription', undefined, { subscriptionId, userId, ended });
      // Stripe keeps canceled subscriptions readable, so on a change event this most likely
      // means the wrong account or key. Canceled is final here, so write nothing; and
      // acknowledge, because retrying cannot make it exist. A deletion needs no read to be true.
      if (!ended) return null;
    }

    const isOver = !live || ended || stored?.status === 'canceled' || live.status === 'canceled';
    // A finished subscription Stripe no longer describes in full still ends here: throwing
    // would redeliver it forever while the row keeps granting the plan.
    if (live && !(isOver && !live.items?.data?.length)) {
      const fields = { ...mirrorFieldsFrom(live), status: isOver ? 'canceled' : live.status };
      await tx.insert(subscriptions).values({
        userId,
        stripeSubscriptionId: subscriptionId,
        ...fields,
        // Clear schedule fields on insert (schedule details set by update-subscription route)
        stripeScheduleId: live.schedule ? String(live.schedule) : null,
        scheduledPriceId: null,
        scheduledChangeDate: null,
      }).onConflictDoUpdate({
        target: subscriptions.stripeSubscriptionId,
        set: {
          ...fields,
          // Clear schedule fields if schedule was released/completed
          ...(live.schedule === null && {
            stripeScheduleId: null,
            scheduledPriceId: null,
            scheduledChangeDate: null,
          }),
          updatedAt: new Date(),
        },
      });
    } else {
      await tx.update(subscriptions)
        .set({ status: 'canceled', updatedAt: new Date() })
        .where(eq(subscriptions.stripeSubscriptionId, subscriptionId));
    }

    // The tier follows ALL of the person's rows, through the resolver the periodic
    // reconciler uses, so ending one subscription keeps a plan another still grants. It is
    // merged with any App Store plan: one plan, whichever store sold it.
    const rows = await tx.select({ status: subscriptions.status, stripePriceId: subscriptions.stripePriceId })
      .from(subscriptions).where(eq(subscriptions.userId, userId));
    const tier = combineTiers(
      deriveTierFromSubscriptions(rows, getPersonalTierFromPrice).tier,
      await appleEntitledTier(tx, userId, new Date()),
    );
    await tx.update(users)
      .set({ subscriptionTier: tier, updatedAt: new Date() })
      .where(eq(users.id, userId));
    return tier;
  });

  if (subscriptionTier === null) return;

  // Storage limits are now computed dynamically from subscription tier - no sync needed

  loggers.api.info('Mirrored subscription for user', { userId, subscriptionTier });
}

async function fundCreditCheckout(event: Stripe.CheckoutSessionCompletedEvent | Stripe.CheckoutSessionAsyncPaymentSucceededEvent) {
  const session = event.data.object;
  const purchase = classifyStripeEvent(event);
  if (purchase.kind !== 'topup') {
    if (session.mode === 'payment' && session.metadata?.kind === 'credit_pack' && session.payment_status === 'paid') {
      loggers.api.warn('Paid Stripe credit checkout has an invalid amount');
    }
    return;
  }

  const funded = await applyStripeFunding(event);
  if (!funded) return;

  // Only the request that committed the durable purchase row attempts a receipt.
  // A failed receipt can be omitted without retrying wallet funding or sending a duplicate.
  void emitCreditsUpdated(funded.userId);
  const buyerEmail = session.customer_details?.email;
  if (!buyerEmail) return;
  try {
    const packLabel = getCreditPack(session.metadata?.packId ?? '')?.label ?? 'Credit top-up';
    const [buyer] = await db.select({ name: users.name }).from(users).where(eq(users.id, funded.userId)).limit(1);
    void sendTopupReceiptEmail({
      session,
      packLabel,
      email: buyerEmail,
      userName: (await decryptUserRow(buyer))?.name ?? 'there',
    });
  } catch {
    loggers.api.warn('Could not look up buyer for top-up receipt');
  }
}

async function handleCheckoutCompleted(session: Stripe.Checkout.Session) {
  if (session.mode === 'subscription' && session.customer) {
    const customerId = session.customer as string;
    const customerEmail = session.customer_details?.email;

    // An org's customer is never linked to a person (SEAT-1, SEAT-7): the payer's email
    // would otherwise make the ORG's customer that person's, and the personal handlers
    // would then read the org's subscription as the person's plan.
    // An agent never holds a Stripe customer either (ADR 0008 Decision 8): never link
    // one by a reserved agent address, and only ever to a human row.
    const customerOrgId = await orgForStripeCustomer(customerId);
    if (customerOrgId) {
      loggers.api.info('Checkout completed for an org customer; not linking it to a person', { customerId, orgId: customerOrgId });
    } else if (customerEmail && !isAgentReservedEmail(customerEmail)) {
      // Update user with stripe customer ID
      await db.update(users)
        .set({
          stripeCustomerId: customerId,
          updatedAt: new Date(),
        })
        .where(and(userEmailMatch(customerEmail), eq(users.accountType, 'human')));

      loggers.api.info('Linked Stripe customer to user', { customerId, email: maskEmail(customerEmail) });
    }

    // Bridge to control-plane: trigger tenant provisioning if metadata.slug is present
    const slug = session.metadata?.slug;
    if (slug) {
      const controlPlaneUrl = process.env.CONTROL_PLANE_URL;
      const stripeSubscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
      const payment = { slug, stripeCustomerId: customerId, stripeSubscriptionId };
      if (!controlPlaneUrl) {
        loggers.api.error('Paid tenant not provisioned: CONTROL_PLANE_URL not set', undefined, { slug });
        alertOperators('A customer paid, but web has no control plane to provision their tenant', payment);
      } else {
        const tier = resolveWebhookMetadataTierForControlPlane(session.metadata?.tier);
        const ownerEmail = session.customer_details?.email || '';
        let response: Response;
        try {
          response = await fetch(`${controlPlaneUrl}/api/tenants`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-API-Key': process.env.CONTROL_PLANE_API_KEY || '',
            },
            body: JSON.stringify({
              slug,
              name: slug,
              ownerEmail,
              tier,
              // Lets the control plane trace the tenant to its payment, and see that this is the same
              // checkout its own Stripe webhook may already have handled.
              stripeCustomerId: customerId,
              stripeSubscriptionId,
            }),
            // It answers once the tenant is recorded, after asking Docker for at most 30 s
            signal: AbortSignal.timeout(60_000),
          });
        } catch (error) {
          alertOperators('A customer paid, but web could not reach the control plane', payment);
          // Throwing makes Stripe send the event again. That is safe: the control plane recognises the
          // same payment.
          throw error;
        }
        if (response.ok) {
          loggers.api.info('Control-plane provisioning triggered', { slug, tier, status: response.status });
          return;
        }
        loggers.api.error('Paid tenant not provisioned: control plane refused', undefined, { slug, tier, status: response.status });
        alertOperators('A customer paid, but the control plane refused their tenant', payment);
        // A 4xx would be the same next time; the control plane may recover from a 5xx
        if (response.status >= 500) throw new Error(`Control plane answered ${response.status}`);
      }
    }
  }
}

async function handlePaymentFailed(invoice: Stripe.Invoice) {
  const customerId = invoice.customer as string;

  // Find user by stripe customer ID
  const user = await db.select()
    .from(users)
    .where(eq(users.stripeCustomerId, customerId))
    .limit(1);

  if (!user.length) {
    loggers.api.warn('User not found for customer ID on payment failure', { customerId });
    return;
  }

  // Payment failure is handled by subscription status changes
  // This is mainly for logging and potential notification logic
  loggers.api.info('Payment failed for user', { userId: user[0].id });
}

async function handleInvoicePaid(invoice: Stripe.Invoice) {
  const customerId = invoice.customer as string;

  // Find user by stripe customer ID
  const user = await db.select()
    .from(users)
    .where(eq(users.stripeCustomerId, customerId))
    .limit(1);

  if (!user.length) {
    loggers.api.warn('User not found for customer ID on invoice paid', { customerId });
    return;
  }

  // Log successful payment
  // This confirms payment was received (more reliable than subscription status alone)
  loggers.api.info('Invoice paid', { userId: user[0].id, invoiceId: invoice.id, amountPaid: invoice.amount_paid });

  // Future: Track discount info for "You saved $X" display
  // if (invoice.discount) {
  //   console.log(`Discount applied: ${invoice.discount.coupon?.name}`);
  // }
}
