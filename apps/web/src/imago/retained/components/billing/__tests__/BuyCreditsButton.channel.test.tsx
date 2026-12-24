// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import type { ReactNode } from 'react';

const mocks = vi.hoisted(() => ({
  channel: 'apple' as 'apple' | 'stripe' | 'none',
  agent: false,
  post: vi.fn(),
  purchase: vi.fn(),
  push: vi.fn(),
}));

vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push: mocks.push }), usePathname: () => '/dashboard' }));
vi.mock('@/imago/retained/hooks/useBillingVisibility', () => ({
  useBillingVisibility: () => ({
    channel: mocks.channel,
    showBilling: mocks.channel === 'stripe',
    showPurchases: mocks.channel !== 'none' && !mocks.agent,
    hideBilling: mocks.channel !== 'stripe',
    isReady: true,
  }),
}));
vi.mock('@/imago/retained/hooks/useCreditBalance', () => ({ useCreditBalance: () => ({ balance: { subscriptionTier: 'pro' } }) }));
vi.mock('@/lib/auth/auth-fetch', () => ({ post: mocks.post }));
vi.mock('@/lib/iap/apple-store', () => ({ purchaseAppleProduct: mocks.purchase }));
vi.mock('@/hooks/useAppleProducts', () => ({
  useAppleProducts: () => ({
    isLoading: false,
    isError: false,
    products: [],
    pro: undefined,
    creditPacks: [
      { kind: 'consumable', productId: 'ai.pagespace.ios.credits.100', credits: 100, displayPrice: '11,99 €', displayName: '100 Credits' },
      { kind: 'consumable', productId: 'ai.pagespace.ios.credits.250', credits: 250, displayPrice: '29,99 €', displayName: '250 Credits' },
      { kind: 'consumable', productId: 'ai.pagespace.ios.credits.500', credits: 500, displayPrice: '58,99 €', displayName: '500 Credits' },
    ],
  }),
}));
// The menu's contents render inline; an item is a button that fires onSelect.
vi.mock('@/imago/retained/components/ui/dropdown-menu', () => {
  const wrapper = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const item = ({ children, onSelect, disabled }: { children?: ReactNode; onSelect?: (e: { preventDefault: () => void }) => void; disabled?: boolean }) => (
    <button type="button" disabled={disabled} onClick={() => onSelect?.({ preventDefault: () => undefined })}>{children}</button>
  );
  return { DropdownMenu: wrapper, DropdownMenuContent: wrapper, DropdownMenuTrigger: wrapper, DropdownMenuItem: item, DropdownMenuLabel: wrapper, DropdownMenuSeparator: () => null };
});

import { BuyCreditsButton } from '../BuyCreditsButton';

describe('BuyCreditsButton by billing channel (Imago)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.agent = false;
  });

  test('Apple channel: App Store packs only', () => {
    mocks.channel = 'apple';
    render(<BuyCreditsButton />);

    assert({
      given: 'the iOS app with StoreKit',
      should: "offer the three App Store packs at StoreKit's localized prices, with no web price and no custom amount",
      actual: {
        prices: ['11,99 €', '29,99 €', '58,99 €'].map((price) => screen.queryByText(price) !== null),
        webPrice: screen.queryByText(/\$\d/) !== null,
        custom: screen.queryByText(/custom amount/i) !== null || screen.queryByRole('spinbutton') !== null,
      },
      expected: { prices: [true, true, true], webPrice: false, custom: false },
    });
  });

  test('Apple channel: buys through In-App Purchase', async () => {
    mocks.channel = 'apple';
    mocks.purchase.mockResolvedValue({ status: 'success', subscriptionTier: 'pro', kind: 'consumable' });
    render(<BuyCreditsButton />);
    fireEvent.click(screen.getByText('29,99 €'));

    await screen.findByText('Credits added.');
    assert({
      given: 'a pack picked in the iOS app',
      should: 'buy that App Store product and never call Stripe',
      actual: { product: mocks.purchase.mock.calls[0]?.[0], stripe: mocks.post.mock.calls.length },
      expected: { product: 'ai.pagespace.ios.credits.250', stripe: 0 },
    });
  });

  test('Stripe channel: Stripe packs and the custom amount', () => {
    mocks.channel = 'stripe';
    render(<BuyCreditsButton />);

    assert({
      given: 'a browser or the Android app',
      should: 'keep the Stripe packs and the custom amount',
      actual: screen.queryByText(/custom amount/i) !== null,
      expected: true,
    });
  });

  test('an AI agent account', () => {
    mocks.agent = true;
    const shown = (['apple', 'stripe'] as const).map((channel) => {
      mocks.channel = channel;
      return render(<BuyCreditsButton />).container.innerHTML;
    });

    assert({
      given: 'an agent in the iOS app, and in a browser',
      should: 'render nothing: it is billed through its owner',
      actual: shown,
      expected: ['', ''],
    });
  });

  test('nothing may be sold', async () => {
    mocks.channel = 'none';
    const { container } = render(<BuyCreditsButton />);
    await waitFor(() => undefined);

    assert({
      given: 'an iOS binary without StoreKit, or a billing-disabled deployment',
      should: 'render nothing',
      actual: container.innerHTML,
      expected: '',
    });
  });
});
