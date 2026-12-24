// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// The plan page waits on several mocked requests; under a full coverage run 1s was not always enough.
configure({ asyncUtilTimeout: 5000 });
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
import PlanPage from './page';
import { fetchWithAuth, post } from '@/lib/auth/auth-fetch';

const state = vi.hoisted(() => ({
  tier: 'pro' as 'free' | 'pro',
  billingHidden: false,
  agent: false,
  channel: 'stripe' as 'stripe' | 'apple' | 'none',
  query: '',
  paymentDocument: true,
}));

const apple = vi.hoisted(() => ({
  purchase: vi.fn(),
  restore: vi.fn(),
  manage: vi.fn(),
}));

const pushMock = vi.hoisted(() => vi.fn());
const replaceMock = vi.hoisted(() => vi.fn());

vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useRouter: () => ({ push: pushMock, replace: replaceMock, refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(state.query),
}));

vi.mock('@/imago/retained/lib/orgs/payment-routes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained/lib/orgs/payment-routes')>()),
  documentAllowsPaymentElement: () => state.paymentDocument,
}));

vi.mock('@/imago/retained/hooks/useBillingVisibility', () => ({
  useBillingVisibility: () => {
    const channel = state.billingHidden ? 'none' : state.channel;
    return {
      showBilling: channel === 'stripe',
      hideBilling: channel !== 'stripe',
      showPurchases: channel !== 'none' && !state.agent,
      isReady: true,
      channel,
    };
  },
}));

vi.mock('@/hooks/useAppleProducts', () => ({
  useAppleProducts: () => ({
    isLoading: false,
    isError: false,
    products: [],
    pro: {
      kind: 'subscription',
      productId: 'ai.pagespace.ios.pro.monthly',
      displayName: 'PageSpace Pro',
      displayPrice: '17,99 €',
      subscriptionPeriod: { unit: 'month', value: 1 },
    },
    creditPacks: [],
  }),
}));

vi.mock('@/lib/iap/apple-store', () => ({
  purchaseAppleProduct: apple.purchase,
  restoreApplePurchases: apple.restore,
  manageAppleSubscriptions: apple.manage,
}));

vi.mock('@/imago/retained/hooks/useCreditBalance', () => ({
  useCreditBalance: () => ({
    balance: {
      billingEnabled: true,
      monthly: { remaining: 900, allowance: 1500, periodEnd: '2026-11-03T12:00:00Z' },
      topup: { remaining: 0 },
      debt: 0,
      spendable: 900,
      reserved: 0,
      subscriptionTier: state.tier,
    },
    isLoading: false,
    isError: false,
  }),
}));

vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: vi.fn(),
  post: vi.fn(),
  getCachedCSRFToken: vi.fn(),
}));

vi.mock('@/imago/retained-adapters/theme', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));

vi.mock('@/imago/retained/components/billing/EmbeddedCheckoutForm', () => ({
  EmbeddedCheckoutForm: ({ onCancel }: { onCancel: () => void }) => <button type="button" onClick={onCancel}>Cancel</button>,
}));

vi.mock('@/imago/retained/components/billing/StripeProvider', () => ({
  StripeProvider: ({ children }: { children: ReactNode }) => children,
}));

// Radix measures its popups and switches with ResizeObserver, which jsdom does not provide.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverStub);

const fetchMock = vi.mocked(fetchWithAuth);
const postMock = vi.mocked(post);

const respondWithTier = (tier: 'free' | 'pro') => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/subscriptions/status') {
      return { ok: true, json: async () => ({ subscriptionTier: tier }) } as unknown as Response;
    }
    return { ok: true, json: async () => ({}) } as unknown as Response;
  });
};

const renderPlan = async () => {
  const view = render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <PlanPage />
    </SWRConfig>,
  );
  // The "Plan" heading renders inside the loading state, so waiting on it left every
  // synchronous query below racing the plan data under a full coverage run; the lede
  // only exists once the data has loaded.
  await screen.findByText(/^You're on /);
  return view;
};

beforeEach(() => {
  vi.clearAllMocks();
  state.tier = 'pro';
  state.billingHidden = false;
  state.channel = 'stripe';
  state.agent = false;
  state.query = '';
  state.paymentDocument = true;
  respondWithTier('pro');
});

afterEach(() => {
  cleanup();
});

describe('PlanPage (/account/plan)', () => {
  test('ledes the current plan with its whole-credit allowance and renewal date', async () => {
    await renderPlan();
    assert({
      given: 'a Pro subscriber with a 150 credit monthly allowance renewing Nov 3',
      should: 'lede the page with the tier, the included credits and the renewal date',
      actual: screen.getByText(/^You're on Pro/).textContent,
      expected: "You're on Pro · 150 credits included each month · renews Nov 3",
    });
  });

  test('renders the Free and Pro columns, tagging the current plan, and no Business column', async () => {
    await renderPlan();
    const columns = screen.getByText('Current Plan').closest('.overflow-hidden') as HTMLElement;
    const headings = Array.from(columns.querySelectorAll('.text-\\[15px\\]')).map((node) => node.textContent);
    assert({
      given: 'a Pro subscriber on personal billing',
      should: 'render the Free and Pro tier columns with Current Plan on Pro and no Business column',
      actual: {
        headings,
        current: screen.getByText('Current Plan').closest('div')?.textContent,
        business: screen.queryByText(/Business/),
      },
      expected: {
        headings: ['Free', 'Pro'],
        current: 'ProCurrent Plan',
        business: null,
      },
    });
  });

  test('renders the feature comparison with whole-credit rows for Free and Pro', async () => {
    await renderPlan();
    const table = screen.getByRole('table');
    assert({
      given: 'the plan page',
      should: 'list credits, AI models, top-ups, storage and max file size for Free and Pro',
      actual: {
        rows: within(table).getAllByRole('row').map((row) => row.textContent),
      },
      expected: {
        rows: [
          'FeatureFreePro',
          'Credits50 credits to start150 credits/mo',
          'AI modelsStandardStandard + Pro',
          'Buy more credits100 credits per $10100 credits per $10',
          'Storage500MB10GB',
          'Max File Size50MB250MB',
        ],
      },
    });
  });

  test('applies a valid promo code through the validate endpoint', async () => {
    postMock.mockResolvedValue({
      valid: true,
      promotionCodeId: 'promo_1',
      coupon: { id: 'c1', name: 'Launch', percentOff: 20, amountOff: null, currency: null, duration: 'once', durationInMonths: null },
      discount: { originalAmount: 1500, discountedAmount: 1200, savings: 300, savingsFormatted: '$3' },
    });
    await renderPlan();
    const promo = screen.getByRole('group', { name: 'Promo code' });
    const input = within(promo).getByPlaceholderText('Enter promo code');
    fireEvent.change(input, { target: { value: 'launch' } });
    fireEvent.click(within(promo).getByRole('button', { name: 'Apply' }));
    await waitFor(() => {
      assert({
        given: 'a valid promo code typed into the header field',
        should: 'validate it through /api/stripe/validate-promo-code',
        actual: postMock.mock.calls[0]?.[0],
        expected: '/api/stripe/validate-promo-code',
      });
    });
  });

  test('shows the promo error for an invalid code', async () => {
    postMock.mockResolvedValue({ valid: false, error: 'Code expired' });
    await renderPlan();
    const promo = screen.getByRole('group', { name: 'Promo code' });
    fireEvent.change(within(promo).getByPlaceholderText('Enter promo code'), { target: { value: 'OLD' } });
    fireEvent.click(within(promo).getByRole('button', { name: 'Apply' }));
    await waitFor(() => {
      assert({
        given: 'a promo code the server rejects',
        should: 'show the server error next to the field',
        actual: screen.queryByText('Code expired') !== null,
        expected: true,
      });
    });
  });

  test('offers the downgrade to Free from a Pro plan, and no upgrade', async () => {
    await renderPlan();
    assert({
      given: 'a Pro subscriber',
      should: 'offer Downgrade to Free Plan and Manage Billing, not Upgrade to Pro',
      actual: {
        downgrade: screen.queryByRole('button', { name: 'Downgrade to Free Plan' }) !== null,
        manage: screen.queryByRole('button', { name: 'Manage Billing' }) !== null,
        upgrade: screen.queryByRole('button', { name: 'Upgrade to Pro' }) !== null,
      },
      expected: { downgrade: true, manage: true, upgrade: false },
    });
  });

  test('a Pro plan bought in the App Store offers no Stripe change, cancel or promo', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/subscriptions/status') {
        return { ok: true, json: async () => ({ subscriptionTier: 'pro', billingProvider: 'apple' }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({}) } as unknown as Response;
    });
    await renderPlan();
    assert({
      given: 'a Pro subscriber whose plan the App Store sold',
      should: 'say it is managed in the App Store and offer no downgrade, billing link or promo field',
      actual: {
        notice: screen.queryByTestId('managed-in-app-store') !== null,
        downgrade: screen.queryByRole('button', { name: 'Downgrade to Free Plan' }) !== null,
        manage: screen.queryByRole('button', { name: 'Manage Billing' }) !== null,
        promo: screen.queryByRole('group', { name: 'Promo code' }) !== null,
      },
      expected: { notice: true, downgrade: false, manage: false, promo: false },
    });
  });

  test('offers Upgrade to Pro, and no downgrade, from the free plan', async () => {
    state.tier = 'free';
    respondWithTier('free');
    await renderPlan();
    assert({
      given: 'a free subscriber',
      should: 'offer Upgrade to Pro and no Downgrade to Free Plan button',
      actual: {
        upgrade: screen.queryByRole('button', { name: 'Upgrade to Pro' }) !== null,
        downgrade: screen.queryByRole('button', { name: 'Downgrade to Free Plan' }) !== null,
      },
      expected: { upgrade: true, downgrade: false },
    });
  });

  test('confirms when a plan change was canceled at Stripe', async () => {
    state.query = 'canceled=true';
    await renderPlan();
    assert({
      given: 'a return from a canceled plan change',
      should: 'show the canceled alert',
      actual: screen.queryByText(/Subscription change was canceled/) !== null,
      expected: true,
    });
  });

  test('applies a header promo to the Pro subscription when checkout starts', async () => {
    state.tier = 'free';
    respondWithTier('free');
    postMock.mockImplementation(async (url: string) => {
      if (url === '/api/stripe/validate-promo-code') {
        return {
          valid: true,
          promotionCodeId: 'promo_1',
          coupon: { id: 'c1', name: 'Launch', percentOff: 20, amountOff: null, currency: null, duration: 'once', durationInMonths: null },
          discount: { originalAmount: 1500, discountedAmount: 1200, savings: 300, savingsFormatted: '$3' },
        } as never;
      }
      if (url === '/api/stripe/create-subscription') return { clientSecret: 'cs_1', subscriptionId: 'sub_1' } as never;
      if (url === '/api/stripe/apply-promo') return { success: true, subscriptionId: 'sub_2', clientSecret: 'cs_2' } as never;
      return {} as never;
    });
    await renderPlan();
    const promo = screen.getByRole('group', { name: 'Promo code' });
    fireEvent.change(within(promo).getByPlaceholderText('Enter promo code'), { target: { value: 'launch' } });
    fireEvent.click(within(promo).getByRole('button', { name: 'Apply' }));
    await within(promo).findByText('LAUNCH');
    fireEvent.click(screen.getByRole('button', { name: 'Upgrade to Pro' }));
    await waitFor(() => {
      assert({
        given: 'a validated header promo and a free subscriber starting Pro checkout',
        should: 'apply the promo to the new subscription through /api/stripe/apply-promo',
        actual: postMock.mock.calls.find(([url]) => url === '/api/stripe/apply-promo')?.[1],
        expected: { subscriptionId: 'sub_1', promotionCodeId: 'promo_1' },
      });
    });
  });

  describe('card form on a document that allows Stripe frames', () => {
    const realLocation = window.location;
    const assignMock = vi.fn();
    const validPromo = {
      valid: true,
      promotionCodeId: 'promo_1',
      coupon: { id: 'c1', name: null, percentOff: 20, amountOff: null, currency: null, duration: 'once', durationInMonths: null },
      discount: { originalAmount: 1500, discountedAmount: 1200, savings: 300, savingsFormatted: '20%' },
    };
    const postedUrls = () => postMock.mock.calls.map(([url]) => url);
    const answerPosts = (promo: object) => postMock.mockImplementation(async (url: string) => {
      if (url === '/api/stripe/validate-promo-code') return promo as never;
      if (url === '/api/stripe/create-subscription') return { clientSecret: 'cs_1', subscriptionId: 'sub_1' } as never;
      if (url === '/api/stripe/apply-promo') return { success: true, subscriptionId: 'sub_2', clientSecret: 'cs_2' } as never;
      return {} as never;
    });

    beforeEach(() => {
      state.tier = 'free';
      respondWithTier('free');
      answerPosts(validPromo);
      Object.defineProperty(window, 'location', { configurable: true, value: { assign: assignMock, origin: realLocation.origin } });
    });
    afterEach(() => {
      Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
    });

    test('reached from another Imago page', async () => {
      state.paymentDocument = false;
      await renderPlan();
      const promo = screen.getByRole('group', { name: 'Promo code' });
      fireEvent.change(within(promo).getByPlaceholderText('Enter promo code'), { target: { value: 'SAVE20' } });
      fireEvent.click(within(promo).getByRole('button', { name: 'Apply' }));
      await within(promo).findByText('SAVE20');
      fireEvent.click(screen.getByRole('button', { name: 'Upgrade to Pro' }));
      assert({
        given: 'Upgrade to Pro on a document that blocks Stripe frames',
        should: 'load the plan page afresh with the promo code, and start nothing at Stripe yet',
        actual: {
          opened: assignMock.mock.calls,
          posts: postedUrls(),
          // The browser's Back button can restore this page exactly as it was left.
          usable: screen.getByRole('button', { name: 'Upgrade to Pro' }).hasAttribute('disabled') === false,
        },
        expected: {
          opened: [['/account/plan?upgrade=pro&promo=SAVE20']],
          posts: ['/api/stripe/validate-promo-code'],
          usable: true,
        },
      });
    });

    test('arriving by that full load', async () => {
      state.query = 'upgrade=pro&promo=SAVE20';
      await renderPlan();
      await screen.findByText('Complete your subscription');
      assert({
        given: 'the upgrade address with a promo code',
        should: 'check the code, start checkout once with it, clean the address and not load again',
        actual: { posts: postedUrls(), replaced: replaceMock.mock.calls, opened: assignMock.mock.calls },
        expected: {
          posts: ['/api/stripe/validate-promo-code', '/api/stripe/customer', '/api/stripe/create-subscription', '/api/stripe/apply-promo'],
          replaced: [['/settings/plan']],
          opened: [],
        },
      });
    });

    test('cancelling after that full load, then upgrading again', async () => {
      state.query = 'upgrade=pro&promo=SAVE20';
      await renderPlan();
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
      const promo = screen.getByRole('group', { name: 'Promo code' });
      const shown = within(promo).queryByText(/SAVE20/) !== null;
      postMock.mockClear();
      fireEvent.click(screen.getByRole('button', { name: 'Upgrade to Pro' }));
      await screen.findByText('Complete your subscription');
      assert({
        given: 'a cancelled checkout whose promo code came in the address',
        should: 'still show the code and apply it to the next checkout',
        actual: { shown, applied: postedUrls().includes('/api/stripe/apply-promo') },
        expected: { shown: true, applied: true },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.click(within(promo).getByRole('button', { name: 'Remove promotion code' }));
      assert({
        given: 'that code removed',
        should: 'offer the empty promo field again',
        actual: within(promo).queryByPlaceholderText('Enter promo code') !== null,
        expected: true,
      });
    });

    test('arriving with a promo code that no longer works', async () => {
      state.query = 'upgrade=pro&promo=SAVE20';
      answerPosts({ valid: false, error: 'This promotion code has expired' });
      await renderPlan();
      await screen.findByText('This promotion code has expired');
      assert({
        given: 'a promo code the server refuses',
        should: 'say so and not start checkout at the full price',
        actual: postedUrls(),
        expected: ['/api/stripe/validate-promo-code'],
      });
    });

    test('the upgrade address opened by someone already on Pro', async () => {
      state.query = 'upgrade=pro';
      state.tier = 'pro';
      respondWithTier('pro');
      await renderPlan();
      assert({
        given: 'a paid plan',
        should: 'start no second checkout',
        actual: postedUrls(),
        expected: [],
      });
    });

    test('the upgrade address on the Apple channel', async () => {
      state.query = 'upgrade=pro';
      state.channel = 'apple';
      await renderPlan();
      assert({
        given: 'the iOS app, which sells through the App Store',
        should: 'start nothing at Stripe',
        actual: postedUrls(),
        expected: [],
      });
    });
  });

  test('does not render the route when billing is disabled', async () => {
    state.billingHidden = true;
    const { container } = render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <PlanPage />
      </SWRConfig>,
    );
    assert({
      given: 'billing disabled for this deployment',
      should: 'render nothing and redirect away from the plan route',
      actual: { html: container.innerHTML, replaced: replaceMock.mock.calls.length > 0 },
      expected: { html: '', replaced: true },
    });
  });

  test('on the Apple channel, sells Pro through In-App Purchase at the App Store price and never Stripe', async () => {
    state.channel = 'apple';
    state.tier = 'free';
    respondWithTier('free');
    await renderPlan();
    const panel = await screen.findByTestId('apple-plan-panel');
    assert({
      given: 'a free viewer in the iOS app with StoreKit',
      should: 'show the Apple plan panel at the localized App Store price, with Subscribe, Restore Purchases, the auto-renew disclosure and Terms/Privacy',
      actual: {
        price: within(panel).getByTestId('apple-plan-price').textContent,
        subscribe: within(panel).queryByRole('button', { name: 'Subscribe' }) !== null,
        restore: within(panel).queryByRole('button', { name: 'Restore Purchases' }) !== null,
        disclosure: within(panel).queryByTestId('apple-auto-renew-disclosure') !== null,
        terms: within(panel).queryByRole('link', { name: 'Terms of Use' }) !== null,
        privacy: within(panel).queryByRole('link', { name: 'Privacy Policy' }) !== null,
      },
      expected: { price: '17,99 €/month', subscribe: true, restore: true, disclosure: true, terms: true, privacy: true },
    });
  });

  test('on the Apple channel, shows no Stripe control and no web price', async () => {
    state.channel = 'apple';
    state.tier = 'free';
    respondWithTier('free');
    await renderPlan();
    await screen.findByTestId('apple-plan-panel');
    assert({
      given: 'the plan page in the iOS app with StoreKit (App Store guideline 3.1.1)',
      should: 'render no Stripe upgrade, promo field, web plan price or web top-up price',
      actual: {
        upgrade: screen.queryByRole('button', { name: 'Upgrade to Pro' }) !== null,
        promo: screen.queryByRole('group', { name: 'Promo code' }) !== null,
        webPlanPrice: screen.queryByText(/\$\d/) !== null,
      },
      expected: { upgrade: false, promo: false, webPlanPrice: false },
    });
  });

  test('on the Apple channel, Subscribe buys through StoreKit and never posts to Stripe', async () => {
    state.channel = 'apple';
    state.tier = 'free';
    respondWithTier('free');
    apple.purchase.mockResolvedValue({ status: 'success', subscriptionTier: 'pro', kind: 'subscription' });
    await renderPlan();
    fireEvent.click(await screen.findByRole('button', { name: 'Subscribe' }));
    await waitFor(() => {
      assert({
        given: 'Subscribe tapped in the iOS app',
        should: 'buy the App Store Pro product and make no /api/stripe call',
        actual: {
          product: apple.purchase.mock.calls[0]?.[0],
          stripe: postMock.mock.calls.some(([url]) => String(url).startsWith('/api/stripe')),
        },
        expected: { product: 'ai.pagespace.ios.pro.monthly', stripe: false },
      });
    });
  });

  test('on the Apple channel, Restore Purchases syncs App Store entitlements', async () => {
    state.channel = 'apple';
    state.tier = 'free';
    respondWithTier('free');
    apple.restore.mockResolvedValue({ applied: 0, refused: 0, failed: 0 });
    await renderPlan();
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Purchases' }));
    assert({
      given: 'Restore Purchases with nothing to restore',
      should: 'restore through StoreKit and say there was nothing to restore',
      actual: (await screen.findByText('No purchases to restore.')) !== null && apple.restore.mock.calls.length === 1,
      expected: true,
    });
  });

  test('in a browser, an AI agent is offered no upgrade and no promo code', async () => {
    const offers = async (agent: boolean) => {
      state.agent = agent;
      state.tier = 'free';
      respondWithTier('free');
      await renderPlan();
      const shown = [
        screen.queryAllByRole('button', { name: 'Upgrade to Pro' }).length > 0,
        screen.queryByRole('group', { name: 'Promo code' }) !== null,
      ];
      cleanup();
      return shown;
    };
    assert({
      given: 'a person, then an agent, on the free plan',
      should: 'sell Pro to the person only',
      actual: [await offers(false), await offers(true)],
      expected: [[true, true], [false, false]],
    });
  });

  test('on the Apple channel, an AI agent is offered no subscription but can restore and cancel one', async () => {
    state.channel = 'apple';
    state.agent = true;
    const offers = async (tier: 'free' | 'pro', billingProvider: 'apple' | null) => {
      fetchMock.mockImplementation(async (url: string) =>
        ({ ok: true, json: async () => (url === '/api/subscriptions/status' ? { subscriptionTier: tier, billingProvider } : {}) }) as unknown as Response);
      await renderPlan();
      const panel = within(await screen.findByTestId('apple-plan-panel'));
      const shown = ['Subscribe', 'Restore Purchases', 'Manage Subscription'].map((name) => panel.queryByRole('button', { name }) !== null);
      const price = panel.queryByTestId('apple-plan-price') !== null;
      cleanup();
      return [...shown, price];
    };

    assert({
      given: 'an agent with no plan, and one Apple already sold a plan to',
      should: 'offer the first only Restore Purchases, and let the second manage its subscription',
      actual: [await offers('free', null), await offers('pro', 'apple')],
      expected: [[false, true, false, false], [false, true, true, true]],
    });
  });

  test('on the Apple channel, a Pro plan bought on the web is not sold again', async () => {
    state.channel = 'apple';
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/subscriptions/status') {
        return { ok: true, json: async () => ({ subscriptionTier: 'pro', billingProvider: 'stripe' }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({}) } as unknown as Response;
    });
    await renderPlan();
    const panel = await screen.findByTestId('apple-plan-panel');
    assert({
      given: 'a Pro subscriber who pays through Stripe, opening the plan in the iOS app',
      should: 'say the plan is managed on the web and offer no Subscribe (no double billing) and no Stripe control',
      actual: {
        managedOnWeb: within(panel).queryByText('Your plan is managed on the web.') !== null,
        subscribe: screen.queryByRole('button', { name: 'Subscribe' }) !== null,
        manageBilling: screen.queryByRole('button', { name: 'Manage Billing' }) !== null,
        downgrade: screen.queryByRole('button', { name: 'Downgrade to Free Plan' }) !== null,
      },
      expected: { managedOnWeb: true, subscribe: false, manageBilling: false, downgrade: false },
    });
  });

  test('refetches the plan when an App Store transaction lands in the background', async () => {
    state.channel = 'apple';
    state.tier = 'free';
    respondWithTier('free');
    await renderPlan();
    await screen.findByTestId('apple-plan-panel');
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/subscriptions/status') {
        return { ok: true, json: async () => ({ subscriptionTier: 'pro', billingProvider: 'apple' }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({}) } as unknown as Response;
    });
    window.dispatchEvent(new Event('pagespace:apple-billing-changed'));
    assert({
      given: 'an Ask to Buy approval or renewal confirmed by the observer',
      should: 'show the new plan without a reload',
      actual: (await screen.findByRole('button', { name: 'Manage Subscription' })) !== null,
      expected: true,
    });
  });

  test('renders nothing on an iOS binary without StoreKit', async () => {
    state.channel = 'none';
    const { container } = render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <PlanPage />
      </SWRConfig>,
    );
    assert({
      given: 'the iOS app on a binary without the PageSpaceStore plugin',
      should: 'render nothing, make no request and redirect away',
      actual: { html: container.innerHTML, replaced: replaceMock.mock.calls.length > 0, fetched: fetchMock.mock.calls.length },
      expected: { html: '', replaced: true, fetched: 0 },
    });
  });
});
