// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { render, screen } from '@testing-library/react';
import { describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';

const state = vi.hoisted(() => ({ channel: 'apple' as 'apple' | 'stripe' | 'none' }));

vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/imago/retained/hooks/useBillingVisibility', () => ({
  useBillingVisibility: () => ({ channel: state.channel, showBilling: state.channel === 'stripe', showPurchases: state.channel !== 'none' }),
}));

import { UpgradeTierButton } from '../UpgradeTierButton';

const upgradeShown = (channel: typeof state.channel) => {
  state.channel = channel;
  const view = render(<UpgradeTierButton isFree />);
  const shown = screen.queryByRole('button', { name: /Upgrade/ }) !== null;
  view.unmount();
  return shown;
};

describe('UpgradeTierButton by billing channel (Imago)', () => {
  test('routes to the plan page wherever the plan page can sell', () => {
    assert({
      given: 'a free viewer on the Apple, Stripe and no-sale channels',
      should: 'offer Upgrade on Apple (In-App Purchase) and Stripe, and not where nothing sells',
      actual: { apple: upgradeShown('apple'), stripe: upgradeShown('stripe'), none: upgradeShown('none') },
      expected: { apple: true, stripe: true, none: false },
    });
  });
});
