// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ showBilling: true, startOrgSubscription: vi.fn() }));
vi.mock('@/imago/retained/hooks/useBillingVisibility', () => ({ useBillingVisibility: () => ({ showBilling: mocks.showBilling }) }));
vi.mock('@/imago/retained-adapters/theme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/imago/retained/components/billing/StripeProvider', () => ({ StripeProvider: () => null }));
vi.mock('@/imago/retained/components/shared/FeedbackDialog', () => ({ FeedbackDialog: () => null }));
vi.mock('./OrgPaymentForm', () => ({ OrgPaymentForm: () => null }));
vi.mock('@/imago/retained/lib/orgs/payment-routes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained/lib/orgs/payment-routes')>()),
  documentAllowsPaymentElement: () => true,
}));
vi.mock('@/lib/orgs/org-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgs/org-api')>()),
  startOrgSubscription: mocks.startOrgSubscription,
}));

import { OrgBillingBanner } from './OrgBillingBanner';

const notice = { kind: 'reactivate' as const, reason: 'canceled' as const, canManageBilling: true as const };
const buttons = () => screen.queryAllByRole('button').map((button) => button.textContent);

describe('OrgBillingBanner in Imago', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.startOrgSubscription.mockResolvedValue({ subscription: {}, payment: { kind: 'none' }, activation: 'active' });
    window.history.replaceState(null, '', '/imago/orgs/org_1/settings/billing?reactivate=1');
  });
  afterEach(cleanup);

  test('on the web, an unpaid organization can be reactivated', async () => {
    mocks.showBilling = true;
    render(<OrgBillingBanner orgId="org_1" orgName="Northwind Labs" notice={notice} />);
    expect(await screen.findByRole('button', { name: 'Reactivate' })).toBeTruthy();
    expect(buttons()).toEqual(['Reactivate', 'Billing portal']);
    expect(mocks.startOrgSubscription).toHaveBeenCalledTimes(1);
  });

  test('in the iOS app, it offers no payment and never starts one', async () => {
    mocks.showBilling = false;
    render(<OrgBillingBanner orgId="org_1" orgName="Northwind Labs" notice={notice} />);
    expect(screen.getByText(/isn.t managed in this app/)).toBeTruthy();
    expect(buttons()).toEqual([]);
    await Promise.resolve();
    expect(mocks.startOrgSubscription).not.toHaveBeenCalled();
  });
});
