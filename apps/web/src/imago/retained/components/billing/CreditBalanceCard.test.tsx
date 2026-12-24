import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import type { CreditBalance } from '@/imago/retained/hooks/useCreditBalance';

const state = vi.hoisted(() => ({ balance: null as CreditBalance | null, channel: 'stripe' as 'stripe' | 'apple' | 'none' }));

vi.mock('@/imago/retained/hooks/useCreditBalance', () => ({
  useCreditBalance: () => ({ balance: state.balance, isLoading: false, isError: false }),
}));
vi.mock('@/imago/retained/hooks/useBillingVisibility', () => ({
  useBillingVisibility: () => ({ channel: state.channel, showBilling: state.channel === 'stripe', showPurchases: state.channel !== 'none' }),
}));
vi.mock('@/imago/retained/components/billing/BuyCreditsButton', () => ({ BuyCreditsButton: () => <button type="button">Buy credits</button> }));
vi.mock('@/imago/retained/components/billing/UpgradeTierButton', () => ({ UpgradeTierButton: ({ isFree }: { isFree: boolean }) => (isFree && state.channel !== 'none' ? <button type="button">Upgrade</button> : null) }));

const { CreditBalanceCard } = await import('./CreditBalanceCard');

const balance = (overrides: Partial<CreditBalance> = {}): CreditBalance => ({
  billingEnabled: true,
  // Cents of credit value: 10 cents to the credit.
  monthly: { remaining: 6120, allowance: 9000, periodEnd: '2026-12-03T12:00:00.000Z' },
  topup: { remaining: 10000 },
  debt: 0,
  spendable: 16120,
  reserved: 0,
  subscriptionTier: 'pro',
  ...overrides,
});

const text = (value: CreditBalance, me: unknown = { accountType: 'human' }) => {
  state.balance = value;
  return renderToStaticMarkup(<SWRConfig value={{ fallback: { '/api/auth/me': me } }}><CreditBalanceCard /></SWRConfig>).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
};

beforeEach(() => {
  state.balance = null;
  state.channel = 'stripe';
});

describe('CreditBalanceCard', () => {
  test('a paid balance', () => {
    const shown = text(balance());

    assert({
      given: 'a Pro balance of 1,612 spendable credits, 1,000 of them top-ups, on a 900 allowance',
      should: 'show the one total, the 900 arriving on Dec 3, and the top-up share',
      actual: [shown.includes('1,612 credits'), shown.includes('900 more on Dec 3'), shown.includes('Includes 1,000 from top-ups')],
      expected: [true, true, true],
    });
  });

  test('rollover never reads as used or reset', () => {
    const shown = text(balance({ spendable: 18000, topup: { remaining: 0 }, monthly: { remaining: 18000, allowance: 9000, periodEnd: '2026-12-03T12:00:00.000Z' } }));

    assert({
      given: 'a carried balance above one allowance',
      should: 'show no "of N used" figure, no meter and no reset date',
      actual: [shown.includes('1,800 credits'), / used/.test(shown), /reset/i.test(shown), state.balance !== null && renderToStaticMarkup(<CreditBalanceCard />).includes('progressbar')],
      expected: [true, false, false, false],
    });
  });

  test('debt is paid out of the next allowance', () => {
    const shown = text(balance({ debt: 2500, spendable: -2500, topup: { remaining: 0 }, monthly: { remaining: 0, allowance: 9000, periodEnd: '2026-12-03T12:00:00.000Z' } }));

    assert({
      given: 'a 250-credit debt on a 900 allowance',
      should: 'promise only the 650 that will arrive',
      actual: [shown.includes('650 more on Dec 3'), shown.includes('900 more')],
      expected: [true, false],
    });
  });

  test('debt already netted from a top-up is not subtracted again', () => {
    const shown = text(balance({ debt: 1000, spendable: 2000, topup: { remaining: 3000 }, monthly: { remaining: 0, allowance: 9000, periodEnd: '2026-12-03T12:00:00.000Z' } }));

    assert({
      given: 'a 100-credit debt against 300 top-up credits, nothing carried, a 900 allowance',
      should: 'promise the 900 the total will actually rise by',
      actual: shown.includes('900 more on Dec 3'),
      expected: true,
    });
  });

  test('a free one-time grant', () => {
    const shown = text(balance({ subscriptionTier: 'free', topup: { remaining: 0 }, spendable: 400, monthly: { remaining: 400, allowance: 1000, periodEnd: null } }));

    assert({
      given: 'a free balance with no period end',
      should: 'show the total with no next grant and no top-up note',
      actual: [shown.includes('40 credits'), shown.includes('more on'), shown.includes('from top-ups')],
      expected: [true, false, false],
    });
  });

  test('a claimed agent', () => {
    const free = { subscriptionTier: 'free' as const, spendable: 400, topup: { remaining: 0 }, monthly: { remaining: 400, allowance: 1000, periodEnd: null } };
    const own = text(balance(free));
    const owners = text(balance({ ...free, billedTo: { userId: 'owner-1', name: 'Grace Hopper' } }));

    assert({
      given: 'a free balance of one’s own, and the same balance billed to an owner',
      should: 'offer to buy and upgrade only on the first, and name the owner on the second',
      actual: [/Buy credits/.test(own) && /Upgrade/.test(own), /buy|upgrade/i.test(owners), owners.includes('Billed to Grace Hopper')],
      expected: [true, false, true],
    });
  });

  test('an unclaimed agent', () => {
    const shown = text(balance({ subscriptionTier: 'free', spendable: 0, topup: { remaining: 0 }, billedTo: null }), { accountType: 'agent', agent: { ownerUserId: null } });

    assert({
      given: 'an AI agent no human pays for yet',
      should: 'show its balance and offer nothing to buy: the server refuses its purchases',
      actual: [shown.includes('0 credits'), /buy|upgrade/i.test(shown)],
      expected: [true, false],
    });
  });

  test('the iOS app with StoreKit', () => {
    state.channel = 'apple';
    const shown = text(balance({ subscriptionTier: 'free', topup: { remaining: 0 }, spendable: 400, monthly: { remaining: 400, allowance: 1000, periodEnd: null } }));

    assert({
      given: 'the Apple channel, where credit packs sell through In-App Purchase',
      should: 'offer Buy credits and say top-ups can be bought, as classic does',
      actual: [shown.includes('Buy credits'), shown.includes('buy top-up credits')],
      expected: [true, true],
    });
  });

  test('an iOS binary without StoreKit', () => {
    state.channel = 'none';
    const shown = text(balance({ subscriptionTier: 'free', topup: { remaining: 0 }, spendable: 400, monthly: { remaining: 400, allowance: 1000, periodEnd: null } }));

    assert({
      given: 'nothing purchasable here',
      should: 'offer no Buy credits and never say how to buy more',
      actual: [shown.includes('Buy credits'), /buy|upgrade/i.test(shown)],
      expected: [false, false],
    });
  });
});
