import { NextResponse } from 'next/server';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { authorizeOrgBillingRequest, ORG_MONEY_WRITE_AUTH } from '@/lib/orgs/org-route-auth';
import { createOrgBillingPortalSession, OrgBillingError } from '@/lib/org-billing/org-subscription';

type Context = { params: Promise<{ orgId: string }> };

/** Where Stripe sends the Owner or Admin back to: the org's billing page, which the iOS app leaves to the browser. */
function orgBillingUrl(orgId: string): string {
  const base = (process.env.WEB_APP_URL ?? '').replace(/\/+$/, '');
  return `${base}/orgs/${encodeURIComponent(orgId)}/settings/billing`;
}

/**
 * POST /api/orgs/[orgId]/billing/portal — a Stripe billing-portal session on the ORG's own
 * customer (SEAT-6: payment method, billing email, invoices), never the caller's personal
 * customer. Owner and Admins only; absent where billing is off (onprem, tenant). An org that
 * has not subscribed yet has no customer: 409, subscribe first.
 */
export async function POST(request: Request, context: Context) {
  const { orgId } = await context.params;
  const gate = await authorizeOrgBillingRequest(request, orgId, 'ADMIN', ORG_MONEY_WRITE_AUTH);
  if (!gate.ok) return gate.response;
  try {
    const session = await createOrgBillingPortalSession(orgId, orgBillingUrl(orgId));
    auditRequest(request, {
      eventType: 'data.read',
      userId: gate.userId,
      resourceType: 'organization',
      resourceId: orgId,
      details: { operation: 'open_org_billing_portal' },
    });
    return NextResponse.json({ url: session.url });
  } catch (error) {
    if (error instanceof OrgBillingError) {
      if (error.code === 'org_not_found') return NextResponse.json({ error: 'Organization not found', code: 'org_not_found' }, { status: 404 });
      if (error.code === 'no_billing_customer') {
        return NextResponse.json({ error: 'This organization has no billing account yet; subscribe first.', code: 'no_billing_customer' }, { status: 409 });
      }
    }
    loggers.api.error('Error opening organization billing portal:', error as Error, { orgId });
    return NextResponse.json({ error: 'Could not reach the billing provider; try again.', code: 'billing_provider_unreachable' }, { status: 502 });
  }
}
