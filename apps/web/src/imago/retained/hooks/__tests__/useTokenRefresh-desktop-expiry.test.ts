// @vitest-environment jsdom
/**
 * A Desktop session whose refresh PageSpace refuses has expired: it is
 * cleared with the reason `'expired'`, so the computers paired to Desktop
 * stay connected on their own machine keys.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('swr', () => ({ useSWRConfig: () => ({ mutate: vi.fn() }) }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({
  post: vi.fn(async () => undefined),
  fetchWithAuth: vi.fn(),
  refreshAuthSession: vi.fn(async () => ({ success: false, shouldLogout: true })),
  clearSessionCache: vi.fn(),
}));

import { useTokenRefresh } from '../useTokenRefresh';

const clearAuth = vi.fn(async () => undefined);

beforeEach(() => {
  clearAuth.mockClear();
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
});
