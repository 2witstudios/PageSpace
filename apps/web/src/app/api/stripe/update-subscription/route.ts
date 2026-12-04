import { NextRequest, NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq, and, inArray, desc } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { subscriptions } from '@pagespace/db/schema/subscriptions';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { stripe, Stripe } from '@/lib/stripe';
import { getUserFriendlyStripeError } from '@/lib/stripe-errors';
import { AGENT_STRIPE_CUSTOMER_REFUSAL } from '@pagespace/lib/billing/stripe-customer-eligibility';
import { personalPlanItems } from '@/lib/stripe/price-config';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { isPersonalPlanPriceId } from '@/lib/subscription/plans';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

/**
 * POST /api/stripe/update-subscription
 * Change subscription plan (upgrade or downgrade).
 * - Upgrades: Applied immediately with proration
 * - Downgrades: Scheduled at period end (no proration)
 */
export async function POST(request: NextRequest) {

  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid plan change' }, { status: 400 });
    }
    const { priceId, isDowngrade = false, promotionCodeId } = body as {
      priceId?: unknown;
      isDowngrade?: unknown;
      promotionCodeId?: unknown;
    };

    if (typeof priceId !== 'string' || !priceId) {
      return NextResponse.json(
        { error: 'Price ID is required' },
        { status: 400 }
      );
    }

    if (typeof isDowngrade !== 'boolean'
      || (promotionCodeId !== undefined && typeof promotionCodeId !== 'string')) {
      return NextResponse.json({ error: 'Invalid plan change' }, { status: 400 });
    }

    // SEAT-2 P1 (independent review, allowlist inversion): only a price id
    // this app recognizes as a PERSONAL plan's current price may be switched
    // to here. This is deny-by-default — it rejects Business, the
    // grandfathered Founder price, and any unrecognized price id, not just
    // the one price id it happens to know is the org plan's.
    if (!isPersonalPlanPriceId(priceId)) {
      return NextResponse.json(
        { error: 'This plan cannot be purchased individually.' },
        { status: 400 }
      );
    }

    // Get user
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }
    if (user.accountType === 'agent') {
      return NextResponse.json({ error: AGENT_STRIPE_CUSTOMER_REFUSAL }, { status: 403 });
    }

    if (!user.stripeCustomerId) {
      return NextResponse.json(
        { error: 'No Stripe customer found' },
        { status: 400 }
      );
    }

    // Get current active subscription (filter by status to avoid returning stale records)
    const [currentSubscription] = await db.select()
      .from(subscriptions)
      .where(and(
        eq(subscriptions.userId, userId),
        inArray(subscriptions.status, ['active', 'trialing', 'past_due'])
      ))
      .orderBy(desc(subscriptions.updatedAt))
      .limit(1);

    if (!currentSubscription?.stripeSubscriptionId) {
      return NextResponse.json(
        { error: 'No active subscription found' },
        { status: 400 }
      );
    }

    // Fetch subscription from Stripe - expand items to get current_period_end
    const subscription = await stripe.subscriptions.retrieve(
      currentSubscription.stripeSubscriptionId,
      { expand: ['items'] }
    );

    if (!['active', 'trialing'].includes(subscription.status)) {
      return NextResponse.json(
        { error: 'Subscription is not active' },
        { status: 400 }
      );
    }

    // The plan item, never items[0]: a storage add-on item may ride along.
    const personalItems = personalPlanItems(subscription.items);
    const currentItemId = personalItems?.planItem.id;
    if (!personalItems || !currentItemId) {
      return NextResponse.json(
        { error: 'No subscription items found' },
        { status: 400 }
      );
    }

    // Update subscription
    if (isDowngrade) {
      // Use subscription schedule to properly defer downgrade to period end.
      // This ensures the user keeps their current plan features until the
      // billing cycle ends, then automatically switches to the new plan.
      const subscriptionItem = personalItems.planItem;
      const currentPriceId = subscriptionItem.price.id;
      // Carry the storage add-on through both phases: a plan change never drops it.
      const storagePhaseItems = personalItems.storageItem && (personalItems.storageItem.quantity ?? 0) > 0
        ? [{ price: personalItems.storageItem.price.id, quantity: personalItems.storageItem.quantity ?? 0 }]
        : [];
      const currentPeriodEnd = subscriptionItem.current_period_end;

      // Check if subscription already has a schedule attached
      let schedule: Stripe.SubscriptionSchedule;
      if (subscription.schedule) {
        // Retrieve existing schedule (schedule can be string or SubscriptionSchedule)
        const scheduleId = typeof subscription.schedule === 'string'
          ? subscription.schedule
          : subscription.schedule.id;
        schedule = await stripe.subscriptionSchedules.retrieve(scheduleId);
      } else {
        // Create a new schedule from the existing subscription
        schedule = await stripe.subscriptionSchedules.create({
          from_subscription: subscription.id,
        });
      }

      // Update schedule with two phases:
      // 1. Current plan until period end
      // 2. New (downgraded) plan starting at period end
      await stripe.subscriptionSchedules.update(schedule.id, {
        phases: [
          {
            items: [{ price: currentPriceId }, ...storagePhaseItems],
            start_date: schedule.phases[0].start_date,
            end_date: currentPeriodEnd,
          },
          {
            items: [{ price: priceId }, ...storagePhaseItems],
            start_date: currentPeriodEnd,
          },
        ],
      });

      // Save schedule info to database for UI display
      await db.update(subscriptions)
        .set({
          stripeScheduleId: schedule.id,
          scheduledPriceId: priceId,
          scheduledChangeDate: new Date(currentPeriodEnd * 1000),
          updatedAt: new Date(),
        })
        .where(eq(subscriptions.stripeSubscriptionId, subscription.id));

      auditRequest(request, { eventType: 'data.write', userId, resourceType: 'subscription', resourceId: subscription.id, details: { action: 'update', priceId, isDowngrade: true } });

      return NextResponse.json({
        subscriptionId: subscription.id,
        scheduleId: schedule.id,
        status: 'scheduled',
        message: 'Plan change scheduled for next billing period',
        effectiveDate: new Date(currentPeriodEnd * 1000).toISOString(),
      });

    } else {
      // If there's an existing schedule (pending downgrade), release it before upgrading
      if (subscription.schedule) {
        const scheduleId = typeof subscription.schedule === 'string'
          ? subscription.schedule
          : subscription.schedule.id;
        await stripe.subscriptionSchedules.release(scheduleId);
      }

      // Apply upgrade immediately with proration
      const updatedSubscription = await stripe.subscriptions.update(
        subscription.id,
        {
          items: [{
            id: currentItemId,
            price: priceId,
          }],
          proration_behavior: 'always_invoice',
          // Apply promotion code if provided
          ...(promotionCodeId && {
            discounts: [{ promotion_code: promotionCodeId }],
          }),
        }
      );

      // Clear any schedule info from database
      await db.update(subscriptions)
        .set({
          stripeScheduleId: null,
          scheduledPriceId: null,
          scheduledChangeDate: null,
          updatedAt: new Date(),
        })
        .where(eq(subscriptions.stripeSubscriptionId, subscription.id));

      auditRequest(request, { eventType: 'data.write', userId, resourceType: 'subscription', resourceId: subscription.id, details: { action: 'update', priceId, isDowngrade: false } });

      return NextResponse.json({
        subscriptionId: updatedSubscription.id,
        status: updatedSubscription.status,
        message: 'Plan upgraded successfully',
      });
    }

  } catch (error) {
    loggers.api.error('Error updating subscription');

    if (error instanceof Stripe.errors.StripeError) {
      return NextResponse.json(
        { error: getUserFriendlyStripeError(error) },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to update subscription' },
      { status: 500 }
    );
  }
}
