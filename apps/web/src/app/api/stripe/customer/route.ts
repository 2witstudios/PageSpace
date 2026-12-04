import { NextRequest, NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { stripe, Stripe } from '@/lib/stripe';
import { decryptUserRow } from '@pagespace/lib/auth/user-repository';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { AGENT_STRIPE_CUSTOMER_REFUSAL } from '@pagespace/lib/billing/stripe-customer-eligibility';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/**
 * GET /api/stripe/customer
 * Get current user's Stripe customer details
 */
export async function GET(request: NextRequest) {

  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    // Get user with stripe customer ID
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // An agent never holds its own Stripe customer (ADR 0008 Decision 8), so a
    // stale customer id on an agent row is never read back from Stripe.
    if (user.accountType === 'agent') {
      return NextResponse.json({ error: AGENT_STRIPE_CUSTOMER_REFUSAL }, { status: 403 });
    }

    if (!user.stripeCustomerId) {
      return NextResponse.json({ customer: null });
    }

    // Fetch customer from Stripe
    const customer = await stripe.customers.retrieve(user.stripeCustomerId);

    if (customer.deleted) {
      // Customer was deleted in Stripe, clear the reference
      await db.update(users)
        .set({ stripeCustomerId: null, updatedAt: new Date() })
        .where(eq(users.id, userId));
      return NextResponse.json({ customer: null });
    }

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'billing_customer', resourceId: 'self', details: { hasCustomer: true } });

    return NextResponse.json({
      customer: {
        id: customer.id,
        email: customer.email,
        name: customer.name,
        address: customer.address,
        defaultPaymentMethod: customer.invoice_settings?.default_payment_method,
      },
    });

  } catch {
    loggers.api.error('Error fetching Stripe customer');
    return NextResponse.json(
      { error: 'Failed to fetch customer' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/stripe/customer
 * Create or get Stripe customer for current user
 */
export async function POST(request: NextRequest) {

  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    // Get user
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // An agent never gets its own Stripe customer (ADR 0008 Decision 8): its AI
    // spend bills its owner once claimed, and its synthetic `.invalid` address
    // could never receive an invoice.
    if (user.accountType === 'agent') {
      return NextResponse.json(
        { error: AGENT_STRIPE_CUSTOMER_REFUSAL },
        { status: 403 }
      );
    }

    // If customer already exists, return it
    if (user.stripeCustomerId) {
      try {
        const existingCustomer = await stripe.customers.retrieve(user.stripeCustomerId);
        if (!existingCustomer.deleted) {
          return NextResponse.json({
            customer: {
              id: existingCustomer.id,
              email: existingCustomer.email,
              name: existingCustomer.name,
              address: existingCustomer.address,
              defaultPaymentMethod: existingCustomer.invoice_settings?.default_payment_method,
            },
            created: false,
          });
        }
      } catch (error) {
        if (!(error instanceof Stripe.errors.StripeError) || error.code !== 'resource_missing') {
          throw error;
        }
      }
    }

    // Create new Stripe customer
    const { email, name } = await decryptUserRow(user);
    const customer = await stripe.customers.create({
      email,
      name: name || undefined,
      metadata: {
        userId: user.id,
      },
    });

    // Save customer ID to user with rollback on failure
    try {
      await db.update(users)
        .set({ stripeCustomerId: customer.id, updatedAt: new Date() })
        .where(eq(users.id, userId));
    } catch (dbError) {
      // Rollback: delete the orphaned Stripe customer
      await stripe.customers.del(customer.id);
      throw dbError;
    }

    return NextResponse.json({
      customer: {
        id: customer.id,
        email: customer.email,
        name: customer.name,
        address: customer.address,
        defaultPaymentMethod: null,
      },
      created: true,
    });

  } catch {
    loggers.api.error('Error creating Stripe customer');
    return NextResponse.json(
      { error: 'Failed to create customer' },
      { status: 500 }
    );
  }
}
