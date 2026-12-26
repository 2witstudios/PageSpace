// @vitest-environment jsdom
import '@/test/imago-setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';
const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth, put: vi.fn() }));
vi.mock('@/stores/useSocketStore', () => ({ useSocketStore: (select: (s: { socket: null }) => unknown) => select({ socket: null }) }));
import { useConversationSpend } from '@/hooks/useConversationSpend';

const choices = [
  { source: 'drive_wallet', walletId: 'drive-wallet', label: 'Product wallet', driveName: 'Product', orgName: 'Org', remainingCents: 100, remainingCredits: '1' },
  { source: 'seat_allowance', walletId: 'pool-wallet', label: 'Org seat', driveName: 'Product', orgName: 'Org', remainingCents: 100, remainingCredits: '1' },
  { source: 'own_credits', walletId: 'own-wallet', label: 'Your credits', driveName: null, orgName: null, remainingCents: 100, remainingCredits: '1' },
];
const chosen = { conversationId: 'c1', driveId: 'product', chosenWalletId: 'own-wallet', options: choices, resolved: { kind: 'spend', source: 'own_credits', walletId: 'own-wallet', fallbackApplied: false, fallbackFrom: null } };
const wrapper = ({ children }: { children: ReactNode }) => <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>{children}</SWRConfig>;
beforeEach(() => {
  vi.clearAllMocks();
});

describe('a source that cannot be read', () => {
  it.each([401, 403, 500])('Given a %s refusal, should say so and not treat the conversation as unsaved', async status => {
    fetchWithAuth.mockResolvedValue(new Response('{}', { status }));
    const { result } = renderHook(() => useConversationSpend('c1'), { wrapper });
    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(result.current.isPending).toBe(false);
    expect(result.current.spend).toBeNull();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('Given a persisted explicit source, should never replace it with the drive default while loading or loaded', async () => {
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify(chosen)));
    const { result } = renderHook(() => useConversationSpend('c1'), { wrapper });
    await waitFor(() => expect(result.current.spend?.chosenWalletId).toBe('own-wallet'));
    expect(result.current.isPending).toBe(false);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('Given a source already shown and then a refusal, should stop showing it rather than masking the refusal', async () => {
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify(chosen)));
    const { result } = renderHook(() => useConversationSpend('c1'), { wrapper });
    await waitFor(() => expect(result.current.spend?.options).toHaveLength(3));
    fetchWithAuth.mockResolvedValue(new Response('{}', { status: 403 }));
    await act(async () => { await result.current.refresh(); });
    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(result.current.isPending).toBe(false);
    expect(result.current.spend).toBeNull();
  });

  it('Given a network failure, should expose the error and no source', async () => {
    fetchWithAuth.mockRejectedValue(new Error('network unavailable'));
    const { result } = renderHook(() => useConversationSpend('c1'), { wrapper });
    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(result.current.isPending).toBe(false);
    expect(result.current.spend).toBeNull();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });
});
