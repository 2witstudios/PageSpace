import { describe, expect, it } from 'vitest';
import { shouldDisableCOEP } from '@/middleware/security-headers';
import { isPaymentElementRoute, paymentRouteFor } from '@/lib/orgs/payment-routes';

describe('payment routes', () => {
  it('a plan upgrade opens on the plan page, with the promo code that was entered', () => {
    expect(paymentRouteFor({ kind: 'upgrade' })).toBe('/account/plan?upgrade=pro');
    expect(paymentRouteFor({ kind: 'upgrade', promoCode: 'A&B 1' })).toBe('/account/plan?upgrade=pro&promo=A%26B+1');
    expect(isPaymentElementRoute('/account/plan')).toBe(true);
    expect(isPaymentElementRoute('/account/plans')).toBe(false);
    expect(isPaymentElementRoute('/account')).toBe(false);
  });

  it('creation and reactivation hard loads remain under the Imago base path', () => {
    expect(paymentRouteFor({ kind: 'create_org' })).toBe('/account/organizations?createOrg=1');
    expect(paymentRouteFor({ kind: 'reactivate', orgId: 'o1' })).toBe('/orgs/o1/settings/billing?reactivate=1');
    expect(isPaymentElementRoute('/account/organizations')).toBe(true);
    expect(isPaymentElementRoute('/orgs/o1/settings/billing')).toBe(true);
    expect(isPaymentElementRoute('/orgs/o1/settings/members')).toBe(false);
  });

  it('every address a payment opens at is served without COEP', () => {
    for (const address of [paymentRouteFor({ kind: 'upgrade' }), paymentRouteFor({ kind: 'create_org' }), paymentRouteFor({ kind: 'reactivate', orgId: 'o1' })]) {
      const { pathname } = new URL(address, 'https://pagespace.test');
      expect([pathname, isPaymentElementRoute(pathname), shouldDisableCOEP(pathname)]).toEqual([pathname, true, true]);
    }
  });

  it('nothing broader: other account and org pages keep COEP', () => {
    for (const path of ['/settings', '/account/plan/', '/account/organizations/x', '/orgs/org_1/settings', '/orgs/org_1/settings/billing/x', '/orgs//settings/billing', '/orgs/a/b/settings/billing', '/account/plan?x']) {
      expect(isPaymentElementRoute(path), path).toBe(false);
    }
  });
});
