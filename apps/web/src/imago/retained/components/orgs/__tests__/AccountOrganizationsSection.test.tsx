// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  useMyOrgs: vi.fn(),
  useOrgRealtime: vi.fn(),
  showBilling: true,
  billingEnabled: true,
  paymentHere: true,
  assign: vi.fn(),
}));

vi.mock('@/imago/retained/hooks/useOrgs', () => ({ useMyOrgs: mocks.useMyOrgs, useOrgRealtime: mocks.useOrgRealtime }));
vi.mock('@/imago/retained/hooks/useBillingVisibility', () => ({ useBillingVisibility: () => ({ showBilling: mocks.showBilling }) }));
vi.mock('@/lib/deployment-mode', () => ({ isBillingEnabled: () => mocks.billingEnabled }));
vi.mock('@/imago/retained/lib/orgs/payment-routes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained/lib/orgs/payment-routes')>()),
  documentAllowsPaymentElement: () => mocks.paymentHere,
}));
vi.mock('@/imago/retained/components/orgs/CreateOrganizationDialog', () => ({
  CreateOrganizationDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog">create dialog</div> : null),
}));

import { AccountOrganizationsSection } from '@/imago/retained/components/orgs/AccountOrganizationsSection';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.showBilling = true;
  mocks.billingEnabled = true;
  mocks.paymentHere = true;
  Object.defineProperty(window, 'location', { value: { ...window.location, search: '', assign: mocks.assign }, writable: true });
  mocks.useMyOrgs.mockReturnValue({
    orgs: [
      { id: 'o1', name: 'Northwind Labs', slug: 'northwind', avatarUrl: null, role: 'OWNER' },
      { id: 'o2', name: 'Acme', slug: 'acme', avatarUrl: null, role: 'MEMBER' },
    ],
    isLoading: false,
  });
});

describe('Account › Organizations', () => {
  it('UI-2 (partial): lists every membership with its role, each linking to its hub', () => {
    render(<AccountOrganizationsSection />);
    expect(screen.getByRole('heading', { name: 'Organizations' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Northwind Labs/ }).getAttribute('href')).toBe('/orgs/o1/settings');
    expect(screen.getByRole('link', { name: /Acme/ }).getAttribute('href')).toBe('/orgs/o2/settings');
    expect(screen.getByText('Owner')).toBeTruthy();
    expect(screen.getByText('Member')).toBeTruthy();
  });

  it('UI-2 (partial): Create opens the create-organization dialog', async () => {
    render(<AccountOrganizationsSection />);
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Create organization/ }));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('UI-6 (partial): from a page served with COEP, Create loads Organizations fresh so the Payment Element can mount', async () => {
    mocks.paymentHere = false;
    render(<AccountOrganizationsSection />);
    await userEvent.click(screen.getByRole('button', { name: /Create organization/ }));
    expect(mocks.assign).toHaveBeenCalledWith('/account/organizations?createOrg=1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('arriving with ?createOrg=1 opens the dialog', () => {
    window.location.search = '?createOrg=1';
    render(<AccountOrganizationsSection />);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('UI-2 Account Settings lists every organization I belong to, each with my role and its hub, plus Create', async () => {
    render(<AccountOrganizationsSection />);
    expect(screen.getByRole('link', { name: /Northwind Labs/ }).getAttribute('href')).toBe('/orgs/o1/settings');
    expect(screen.getByRole('link', { name: /Acme/ }).getAttribute('href')).toBe('/orgs/o2/settings');
    expect(screen.getByText('Owner')).toBeTruthy();
    expect(screen.getByText('Member')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Create organization/ }));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('offers Create to someone in no org yet', () => {
    mocks.useMyOrgs.mockReturnValue({ orgs: [], isLoading: false });
    render(<AccountOrganizationsSection />);
    expect(screen.getByRole('button', { name: /Create organization/ })).toBeTruthy();
  });

  it('hides Create where purchases are hidden (iOS), since creating takes a card', () => {
    mocks.showBilling = false;
    render(<AccountOrganizationsSection />);
    expect(screen.queryByRole('button', { name: /Create organization/ })).toBeNull();
  });

  it('keeps Create on a deployment without billing (onprem), where no card is asked', () => {
    mocks.billingEnabled = false;
    mocks.showBilling = false;
    render(<AccountOrganizationsSection />);
    expect(screen.getByRole('button', { name: /Create organization/ })).toBeTruthy();
  });
});
