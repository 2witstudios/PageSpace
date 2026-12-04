import { NextRequest, NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { stripe, Stripe } from '@/lib/stripe';
import { decryptUserRow } from '@pagespace/lib/auth/user-repository';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import {
  assertMayHoldStripeCustomer,
  AgentStripeCustomerRefusedError,
  AGENT_STRIPE_CUSTOMER_REFUSAL,
} from '@pagespace/lib/billing/stripe-customer-eligibility';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/**
 * GET /api/stripe/billing-address
 * Get the billing address for the current user.
 */
export async function GET(request: NextRequest) {

  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    // Get user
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
      auditRequest(request, { eventType: 'data.read', userId, resourceType: 'billing_address', resourceId: 'self', details: { hasCustomer: false } });
      const { name, email } = await decryptUserRow(user);
      return NextResponse.json({ address: null, name, email });
    }

    // Get customer
    const customer = await stripe.customers.retrieve(user.stripeCustomerId);
    if (customer.deleted) {
      auditRequest(request, { eventType: 'data.read', userId, resourceType: 'billing_address', resourceId: 'self', details: { hasCustomer: false } });
      const { name, email } = await decryptUserRow(user);
      return NextResponse.json({ address: null, name, email });
    }

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'billing_address', resourceId: 'self', details: { hasCustomer: true } });

    const { name, email } = await decryptUserRow({
      name: customer.name ? null : user.name,
      email: customer.email ? null : user.email,
    });
    return NextResponse.json({
      address: customer.address,
      name: customer.name || name,
      email: customer.email || email,
    });

  } catch {
    loggers.api.error('Error fetching billing address');
    return NextResponse.json(
      { error: 'Failed to fetch billing address' },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/stripe/billing-address
 * Update the billing address for the current user.
 * Body: { name?: string, address: { line1, line2?, city, state, postal_code, country } }
 */
export async function PUT(request: NextRequest) {

  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    const body = await request.json();
    const { name, address } = body;

    // Validate address
    if (!address || !address.line1 || !address.city || !address.country) {
      return NextResponse.json(
        { error: 'Address line1, city, and country are required' },
        { status: 400 }
      );
    }

    // Get user
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // An agent never holds its own Stripe customer (ADR 0008 Decision 8) —
    // refused before any Stripe call, whether or not a customer id exists.
    assertMayHoldStripeCustomer(user);

    // Get or create customer with rollback on failure
    let customerId = user.stripeCustomerId;
    if (!customerId) {
      const account = await decryptUserRow(user);
      const customer = await stripe.customers.create({
        email: account.email,
        name: name || account.name || undefined,
        address: {
          line1: address.line1,
          line2: address.line2 || undefined,
          city: address.city,
          state: address.state || undefined,
          postal_code: address.postal_code || undefined,
          country: address.country,
        },
        metadata: { userId: user.id },
      });
      customerId = customer.id;

      try {
        await db.update(users)
          .set({ stripeCustomerId: customerId, updatedAt: new Date() })
          .where(eq(users.id, userId));
      } catch (dbError) {
        // Rollback: delete the orphaned Stripe customer
        await stripe.customers.del(customerId);
        throw dbError;
      }

      auditRequest(request, { eventType: 'data.write', userId, resourceType: 'billing_address', resourceId: customerId, details: { action: 'update' } });

      return NextResponse.json({
        success: true,
        address: customer.address,
        name: customer.name,
      });
    }

    // Update existing customer
    const customer = await stripe.customers.update(customerId, {
      name: name || undefined,
      address: {
        line1: address.line1,
        line2: address.line2 || undefined,
        city: address.city,
        state: address.state || undefined,
        postal_code: address.postal_code || undefined,
        country: address.country,
      },
    });

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'billing_address', resourceId: customerId, details: { action: 'update' } });

    return NextResponse.json({
      success: true,
      address: customer.address,
      name: customer.name,
    });

  } catch (error) {
    loggers.api.error('Error updating billing address');

    if (error instanceof AgentStripeCustomerRefusedError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }

    if (error instanceof Stripe.errors.StripeError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to update billing address' },
      { status: 500 }
    );
  }
}
