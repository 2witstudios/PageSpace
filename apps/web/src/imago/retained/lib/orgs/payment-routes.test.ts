import { describe, expect, test } from 'vitest';
import { isPaymentElementRoute, paymentRouteFor } from './payment-routes';

describe('Imago payment documents', () => {
  test('a plan upgrade opens on the plan page, with the promo code that was entered', () => {
    expect(paymentRouteFor({ kind: 'upgrade' })).toBe('/imago/account/plan?upgrade=pro');
    expect(paymentRouteFor({ kind: 'upgrade', promoCode: 'A&B 1' })).toBe('/imago/account/plan?upgrade=pro&promo=A%26B+1');
    expect(isPaymentElementRoute('/imago/account/plan')).toBe(true);
    expect(isPaymentElementRoute('/imago/account/plans')).toBe(false);
    expect(isPaymentElementRoute('/imago/account')).toBe(false);
  });

  test('creation and reactivation hard loads remain under the Imago base path', () => {
    expect(paymentRouteFor({ kind: 'create_org' })).toBe('/imago/account/organizations?createOrg=1');
    expect(paymentRouteFor({ kind: 'reactivate', orgId: 'o1' })).toBe('/imago/orgs/o1/settings/billing?reactivate=1');
    expect(isPaymentElementRoute('/imago/account/organizations')).toBe(true);
    expect(isPaymentElementRoute('/imago/orgs/o1/settings/billing')).toBe(true);
    expect(isPaymentElementRoute('/imago/orgs/o1/settings/members')).toBe(false);
  });
});
