// @vitest-environment jsdom
import '@/test/imago-setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
const { fetchWithAuth, put } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth, put }));
vi.mock('@/stores/useSocketStore', () => ({ useSocketStore: (select: (s: { socket: null }) => unknown) => select({ socket: null }) }));
import { SpendStrip } from './spend-strip';

const choices = [
  { source: 'drive_wallet', walletId: 'drive-wallet', label: 'Product wallet', driveName: 'Product', orgName: 'Org', remainingCents: 100, remainingCredits: '100' },
  { source: 'seat_allowance', walletId: 'pool-wallet', label: 'Org seat', driveName: 'Product', orgName: 'Org', remainingCents: 100, remainingCredits: '100' },
  { source: 'own_credits', walletId: 'own-wallet', label: 'Your credits', driveName: null, orgName: null, remainingCents: 100, remainingCredits: '100' },
];
const stored = { conversationId: 'c1', driveId: 'product', chosenWalletId: null, options: choices, resolved: { kind: 'spend', source: 'drive_wallet', walletId: 'drive-wallet', fallbackApplied: false, fallbackFrom: null } };
const chosen = { ...stored, chosenWalletId: 'own-wallet', resolved: { ...stored.resolved, source: 'own_credits', walletId: 'own-wallet' } };
const wrapper = ({ children }: { children: ReactNode }) => <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>{children}</SWRConfig>;
beforeEach(() => {
  vi.clearAllMocks();
  fetchWithAuth.mockImplementation(async () => new Response(JSON.stringify(stored)));
  put.mockResolvedValue(chosen);
});

describe('the source before the first message', () => {
  it('should name it and permit a deliberate alternate', async () => {
    render(<SpendStrip conversationId="c1" driveId="product" />, { wrapper });
    expect(await screen.findByRole('status', { name: 'Spending from' })).toHaveTextContent('Product wallet');
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    fireEvent.click(screen.getByRole('radio', { name: /Your credits/ }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/api/wallets/conversations/c1', { walletId: 'own-wallet' }));
    expect(screen.getByRole('status', { name: 'Spending from' })).toHaveTextContent('Your credits');
  });

  it('should leave the composer quiet about a healthy source once there are messages', async () => {
    const { container } = render(<SpendStrip conversationId="c1" driveId="product" hasMessages />, { wrapper });
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await waitFor(() => expect(container.querySelector('[data-testid="composer-spend-strip-pending"]')).toBeNull());
    expect(screen.queryByRole('status', { name: 'Spending from' })).toBeNull();
  });
});
