// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

afterEach(cleanup);
import { SWRConfig } from 'swr';

const { visibility, fetchWithAuth } = vi.hoisted(() => ({
  visibility: { showBilling: true },
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/imago/retained/hooks/useBillingVisibility', () => ({ useBillingVisibility: () => visibility }));
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth,
  post: vi.fn(),
  del: vi.fn(),
  ApiRequestError: class extends Error {},
}));
vi.mock('@/stores/useEditingSession', () => ({ useEditingSession: vi.fn() }));
vi.mock('@/imago/retained/components/billing/StripeProvider', () => ({ StripeProvider: () => null }));
vi.mock('@stripe/react-stripe-js', () => ({ PaymentElement: () => null, useElements: () => null, useStripe: () => null }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { DedicatedTierSection, parkedNoticeFor } from '../DriveEnvAppPane';
import type { DriveEnvAppDTO } from '@/hooks/drive-envs/useDriveEnvApp';

const PURCHASE_CTA = /\b(buy|purchase|upgrade|top.?up|add credits|always-on plan)\b/i;
const app = { id: 'app-1', tier: 'metered', status: 'running' } as unknown as DriveEnvAppDTO;

const renderSection = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <DedicatedTierSection app={app} isOwner driveId="d1" envId="e1" />
    </SWRConfig>,
  );

describe('DriveEnvAppPane — always-on purchase', () => {
  beforeEach(() => {
    visibility.showBilling = true;
    fetchWithAuth.mockReset();
    fetchWithAuth.mockResolvedValue({ ok: true, json: () => Promise.resolve({ subscription: null, purchasable: true }) });
  });

  it('given a drive owner on the web with a purchasable app, should offer the always-on purchase', async () => {
    renderSection();
    expect(await screen.findByRole('button', { name: 'Buy always-on' })).toBeTruthy();
  });

  it('given a drive owner in the iOS app, should offer no always-on purchase', async () => {
    visibility.showBilling = false;
    renderSection();
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(0));
    expect(screen.queryByRole('button', { name: 'Buy always-on' })).toBeNull();
  });

  it('given a parked app where billing is hidden, should explain the pause without a purchase instruction', () => {
    expect(parkedNoticeFor(false)).not.toMatch(PURCHASE_CTA);
  });

  it('given a parked app on the web, should still point to topping up or the always-on plan', () => {
    expect(parkedNoticeFor(true)).toMatch(/top up/i);
  });

  it('WAL-2 (partial) given an app paused on its creator\'s allowance, says it returns by itself and who can resume it — and sells nothing', () => {
    const notice = parkedNoticeFor(true, 'parked: org_member_cap_reached');
    expect(notice).toMatch(/returns automatically when that allowance renews/);
    expect(notice).toMatch(/its creator, the drive lead or an org admin can resume it sooner/);
    expect(notice).not.toMatch(PURCHASE_CTA);
  });
});
