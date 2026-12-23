/**
 * The routes that mount Stripe's Payment Element (UI-6), path-exact: Settings (the
 * create-organization dialog), your own Plan page (Upgrade to Pro) and an org's Plan & seats page
 * (Reactivate). The js.stripe.com frames do not load under COEP credentialless, so the middleware
 * must serve each without it: its own list is IMAGO_STRIPE_ROUTES in middleware/security-headers.ts,
 * and the test here checks that it covers these.
 *
 * COEP belongs to the DOCUMENT, so a client-side navigation into one of these routes keeps the
 * previous page's COEP. Surfaces elsewhere therefore open payment with a full page load to
 * paymentRouteFor(...) (see documentAllowsPaymentElement).
 */
const PAYMENT_ROUTES: readonly RegExp[] = [/^\/imago\/account\/organizations$/, /^\/imago\/account\/plan$/, /^\/imago\/orgs\/[^/]+\/settings\/billing$/];

export const isPaymentElementRoute = (pathname: string): boolean => PAYMENT_ROUTES.some((r) => r.test(pathname));

export type PaymentSurface = { kind: 'create_org' } | { kind: 'reactivate'; orgId: string } | { kind: 'upgrade'; promoCode?: string };

export function paymentRouteFor(surface: PaymentSurface): string {
  if (surface.kind === 'upgrade') {
    return `/imago/account/plan?${new URLSearchParams({ upgrade: 'pro', ...(surface.promoCode && { promo: surface.promoCode }) })}`;
  }
  return surface.kind === 'create_org' ? '/imago/account/organizations?createOrg=1' : `/imago/orgs/${encodeURIComponent(surface.orgId)}/settings/billing?reactivate=1`;
}

/** Whether THIS document was loaded on a payment route (so it was served without COEP). */
export function documentAllowsPaymentElement(): boolean {
  if (typeof window === 'undefined') return false;
  const entry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const loadedAt = entry?.name ? new URL(entry.name).pathname : window.location.pathname;
  return isPaymentElementRoute(loadedAt);
}
