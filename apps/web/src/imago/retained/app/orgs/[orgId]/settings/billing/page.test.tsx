// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

const billing = vi.hoisted(() => ({ channel: 'apple' }));
vi.mock('@/imago/retained/hooks/useBillingVisibility', () => ({ useBillingVisibility: () => ({ showBilling: false, channel: billing.channel }) }));
vi.mock('@/imago/retained/components/orgs/OrgSettingsShell', () => ({
  OrgSettingsShell: ({ children }: { children: (ctx: object) => ReactNode }) => <main>{children({})}</main>,
}));

import OrgBillingPage from './page';

describe('an organization’s Plan & seats page where Stripe may not sell', () => {
  afterEach(cleanup);

  test.each([
    ['apple', "Organization plans are managed by your organization's admin."],
    ['none', 'Billing is not available here.'],
  ])('on the %s channel, only says who manages it', (channel, text) => {
    billing.channel = channel;
    const { container } = render(<OrgBillingPage />);
    expect(container.textContent).toBe(text);
    expect(container.querySelectorAll('a, button')).toHaveLength(0);
  });
});
