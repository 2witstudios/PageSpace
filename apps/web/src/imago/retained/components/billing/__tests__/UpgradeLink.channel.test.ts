import { describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';

vi.mock('@/imago/retained-adapters/link', () => ({ default: () => null }));
vi.mock('@/imago/retained/hooks/useBillingVisibility', () => ({ useBillingVisibility: () => ({}) }));

import { upgradeLinkAllowed } from '../UpgradeLink';

describe('upgradeLinkAllowed (Imago)', () => {
  test('Apple channel', () => {
    assert({
      given: 'the iOS app with StoreKit',
      should: "link to the plan page (it sells through In-App Purchase) by classic's or Imago's address, and never to a Stripe page",
      actual: {
        classicPlan: upgradeLinkAllowed('apple', false, '/settings/plan'),
        imagoPlan: upgradeLinkAllowed('apple', false, '/account/plan?from=memory'),
        billing: upgradeLinkAllowed('apple', false, '/settings/billing'),
        imagoBilling: upgradeLinkAllowed('apple', false, '/account/billing'),
      },
      expected: { classicPlan: true, imagoPlan: true, billing: false, imagoBilling: false },
    });
  });

  test('Stripe and no-sale channels', () => {
    assert({
      given: 'the Stripe channel, then nowhere that may sell',
      should: 'link to any purchase page on Stripe, and to none where nothing sells',
      actual: {
        stripe: upgradeLinkAllowed('stripe', true, '/settings/billing'),
        none: upgradeLinkAllowed('none', false, '/settings/plan'),
      },
      expected: { stripe: true, none: false },
    });
  });
});
