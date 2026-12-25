/**
 * A Desktop session whose refresh PageSpace refuses has expired: it is
 * cleared with the reason `'expired'`, so the computers paired to Desktop
 * stay connected on their own machine keys.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const push = vi.hoisted(() => vi.fn());
vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('swr', () => ({ useSWRConfig: () => ({ mutate: vi.fn() }) }));
vi.mock('@/lib/auth/auth-fetch', () => ({
  post: vi.fn(async () => undefined),
  fetchWithAuth: vi.fn(),
  refreshAuthSession: vi.fn(async () => ({ success: false, shouldLogout: true })),
  clearSessionCache: vi.fn(),
}));

import { useTokenRefresh } from '../useTokenRefresh';

const clearAuth = vi.fn(async () => undefined);

beforeEach(() => {
  clearAuth.mockClear();
  push.mockClear();
  Object.defineProperty(window, 'electron', { configurable: true, value: { isDesktop: true, auth: { clearAuth } } });
});

afterEach(() => {
  Reflect.deleteProperty(window, 'electron');
});

describe('Desktop: a refresh PageSpace refuses', () => {
  it('clears the stored session as expired, not as a sign-out', async () => {
    const { result } = renderHook(() => useTokenRefresh());
    await act(async () => { await result.current.refreshToken(); });
    expect(clearAuth).toHaveBeenCalledOnce();
    expect(clearAuth).toHaveBeenCalledWith('expired');
  });

  it.each([
    ['the screen it expired on', '/d/drive/files/page?view=1', '/d/drive/files/page?view=1'],
    ['sign-in, which the auth:expired listener already opened', `/auth/signin?next=${encodeURIComponent('/d/drive/files/page?view=1')}`, '/d/drive/files/page?view=1'],
    ['a share page', '/s/share-token', '/s/share-token'],
  ])('keeps the screen to come back to, from %s', async (_from, address, next) => {
    window.history.replaceState(null, '', address);
    const { result } = renderHook(() => useTokenRefresh());
    await act(async () => { await result.current.refreshToken(); });
    expect(push).toHaveBeenCalledWith(`/auth/signin?next=${encodeURIComponent(next)}`);
  });
});
