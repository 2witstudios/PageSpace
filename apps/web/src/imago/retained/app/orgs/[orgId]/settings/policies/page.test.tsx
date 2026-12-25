// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ORG_POLICIES } from '@pagespace/lib/organizations/policies-core';
import { ApiRequestError } from '@/lib/auth/auth-fetch';

const mocks = vi.hoisted(() => ({
  notice: undefined as undefined | Record<string, unknown>,
  policies: {} as Record<string, unknown>,
  patchOrgPolicies: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/imago/retained-adapters/navigation', async (original) => ({ ...(await original<object>()), useParams: () => ({ orgId: 'org_nw' }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/imago/retained-adapters/theme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('swr', async (importOriginal) => {
  const real = await importOriginal<typeof import('swr')>();
  return {
    ...real,
    default: () => ({ data: { providers: [{ slug: 'github', name: 'GitHub' }, { slug: 'slack', name: 'Slack' }] } }),
    useSWRConfig: () => ({ mutate: vi.fn() }),
  };
});
vi.mock('sonner', () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock('@/imago/retained/hooks/useOrgs', () => ({
  useOrg: () => ({
    org: { organization: { id: 'org_nw', name: 'Northwind Labs', slug: 'northwind', avatarUrl: null, ownerId: 'u_jono', createdAt: '' }, viewer: { userId: 'u_priya', role: 'ADMIN' }, billingNotice: mocks.notice },
    isLoading: false,
    mutate: vi.fn(),
  }),
  useOrgRealtime: vi.fn(),
  useOrgAdminRead: () => ({ data: { policies: mocks.policies } }),
}));
vi.mock('@/lib/orgs/org-api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/orgs/org-api')>()), patchOrgPolicies: mocks.patchOrgPolicies }));

import { useEditingStore } from '@/stores/useEditingStore';
import { useDriveStore } from '@/hooks/useDrive';
import OrgPoliciesPage from './page';

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.notice = undefined;
  mocks.policies = { ...DEFAULT_ORG_POLICIES, guests: 'approve', publicShareLinks: false, persistentEnvironments: false, seatAllowanceCents: 1_500 };
  mocks.patchOrgPolicies.mockResolvedValue({ policies: mocks.policies, changed: [], suspended: {}, restored: {}, blocked: {} });
});

const sw = (name: string) => screen.getByRole('switch', { name }) as HTMLButtonElement;

describe('org Policies page', () => {
  it('UI-7 (partial): the controls match the real policy fields and their values', () => {
    render(<OrgPoliciesPage />);
    expect(screen.getByRole('combobox', { name: 'Guests from outside the organization' }).textContent).toContain('Admins approve');
    expect(sw('Public share links').getAttribute('aria-checked')).toBe('false');
    expect(sw('Publish pages to the web').getAttribute('aria-checked')).toBe('true');
    expect(sw('Persistent environments').getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('combobox', { name: 'Lowest default role in Open drives' }).textContent).toContain('View');
    expect((screen.getByLabelText('Seat allowance in credits a month') as HTMLInputElement).value).toBe('150');
    expect(screen.getByRole('checkbox', { name: 'Anthropic' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'GitHub' })).toBeTruthy();
    expect(screen.getByText(/create it Restricted, give it an Edit default role, then switch it to Open/i)).toBeTruthy();
  });

  it('POL-2 (partial): changing the guests policy saves at once and reports what it suspended', async () => {
    mocks.patchOrgPolicies.mockResolvedValue({ policies: {}, changed: ['guests'], suspended: { guests: 3 }, restored: {}, blocked: {} });
    render(<OrgPoliciesPage />);
    await userEvent.click(screen.getByRole('combobox', { name: 'Guests from outside the organization' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Off' }));
    await waitFor(() => expect(mocks.patchOrgPolicies).toHaveBeenCalledWith('org_nw', { guests: 'off' }));
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Saved. 3 guests suspended.');
  });

  it('POL-3 (partial) POL-10 (partial): boolean policies are switches', async () => {
    render(<OrgPoliciesPage />);
    await userEvent.click(sw('Public share links'));
    await waitFor(() => expect(mocks.patchOrgPolicies).toHaveBeenCalledWith('org_nw', { publicShareLinks: true }));
    await userEvent.click(sw('Persistent environments'));
    await waitFor(() => expect(mocks.patchOrgPolicies).toHaveBeenCalledWith('org_nw', { persistentEnvironments: true }));
  });

  it('reads the drives again after a change to web publishing only, as each says whether it can publish', async () => {
    const refreshDrives = vi.fn(async () => {});
    useDriveStore.setState({ refreshDrives });
    render(<OrgPoliciesPage />);
    await userEvent.click(sw('Public share links'));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledTimes(1));
    expect(refreshDrives).not.toHaveBeenCalled();
    await userEvent.click(sw('Publish pages to the web'));
    await waitFor(() => expect(refreshDrives).toHaveBeenCalledTimes(1));
  });

  it('POL-8 (partial): unchecking a provider from Unrestricted allows every other provider explicitly', async () => {
    render(<OrgPoliciesPage />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'xAI (Grok)' }));
    await waitFor(() => expect(mocks.patchOrgPolicies).toHaveBeenCalled());
    const list = mocks.patchOrgPolicies.mock.calls[0][1].providerAllowlist as string[];
    expect(list).toContain('anthropic');
    expect(list).not.toContain('xai');
  });

  it('POL-7 (partial): the seat allowance is saved in credits as whole cents', async () => {
    render(<OrgPoliciesPage />);
    const input = screen.getByLabelText('Seat allowance in credits a month');
    await userEvent.clear(input);
    await userEvent.type(input, '200');
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    await waitFor(() => expect(mocks.patchOrgPolicies).toHaveBeenCalledWith('org_nw', { seatAllowanceCents: 2_000 }));
  });

  it('keeps an allowance typed but not saved when another policy changes, and follows the saved one after', async () => {
    const { rerender } = render(<OrgPoliciesPage />);
    const input = screen.getByLabelText('Seat allowance in credits a month') as HTMLInputElement;
    const savedElsewhere = (patch: object) => {
      mocks.policies = { ...mocks.policies, ...patch };
      rerender(<OrgPoliciesPage />);
    };
    await userEvent.clear(input);
    await userEvent.type(input, '200');
    await userEvent.click(sw('Public share links'));
    savedElsewhere({ publicShareLinks: true });
    expect(input.value).toBe('200');
    savedElsewhere({ seatAllowanceCents: 2_000 });
    expect(input.value).toBe('200');
    savedElsewhere({ seatAllowanceCents: 3_000 });
    expect(input.value).toBe('300');
    // Typed back to the saved amount: nothing is left to save.
    await userEvent.type(input, '{Backspace}1');
    await userEvent.type(input, '{Backspace}0');
    savedElsewhere({ seatAllowanceCents: 4_000 });
    expect(input.value).toBe('400');
  });

  it('typing an allowance holds refreshes back until the field, or the page, is left', async () => {
    const holds = () => useEditingStore.getState().isAnyEditing();
    const { unmount } = render(<OrgPoliciesPage />);
    const input = screen.getByLabelText('Seat allowance in credits a month');
    await userEvent.click(input);
    expect(holds()).toBe(true);
    await userEvent.tab();
    expect(holds()).toBe(false);
    await userEvent.click(input);
    unmount();
    expect(holds()).toBe(false);
  });

  it('POL-6 (partial): raising the floor while an Open drive sits below it lists those drives', async () => {
    mocks.patchOrgPolicies.mockRejectedValue(new ApiRequestError('raw', 403, { error: 'raw', code: 'org_policy', policy: 'openDriveRoleFloor', drives: [{ id: 'd_prod', name: 'Product' }] }));
    render(<OrgPoliciesPage />);
    await userEvent.click(screen.getByRole('combobox', { name: 'Lowest default role in Open drives' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Edit' }));
    expect(await screen.findByRole('link', { name: 'Product' })).toBeTruthy();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('SEAT-9 (partial) D-OW-33: while lapsed, restricting works and loosening is paused', async () => {
    mocks.notice = { kind: 'reactivate', reason: 'canceled', canManageBilling: true };
    render(<OrgPoliciesPage />);
    expect(sw('Public share links').disabled).toBe(true);
    expect(sw('Publish pages to the web').disabled).toBe(false);
    expect(screen.getByText('Off is available. On is paused while unpaid.')).toBeTruthy();
    await userEvent.click(screen.getByRole('combobox', { name: 'Guests from outside the organization' }));
    expect((await screen.findByRole('option', { name: 'On' })).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('option', { name: 'Off' }).getAttribute('aria-disabled')).not.toBe('true');
    await userEvent.keyboard('{Escape}');
    const input = screen.getByLabelText('Seat allowance in credits a month');
    await userEvent.clear(input);
    await userEvent.type(input, '200');
    expect((screen.getAllByRole('button', { name: 'Save' })[0] as HTMLButtonElement).disabled).toBe(true);
    await userEvent.clear(input);
    await userEvent.type(input, '100');
    expect((screen.getAllByRole('button', { name: 'Save' })[0] as HTMLButtonElement).disabled).toBe(false);
  });
});
