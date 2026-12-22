// @vitest-environment jsdom
/**
 * A login that expires in PageSpace Desktop clears the stored session with
 * the reason `'expired'`, so Desktop keeps the computers paired to it
 * connected: they authenticate with their own machine keys, not the login.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({
  clearCSRFToken: vi.fn(),
  refreshAuthSession: vi.fn(),
  clearSessionCache: vi.fn(),
}));
vi.mock('@/imago/retained/lib/navigation/app-navigator', () => ({ navigateInApp: vi.fn() }));

import { authStoreHelpers } from '../useAuthStore';

const clearAuth = vi.fn(async () => undefined);

beforeEach(() => {
  clearAuth.mockClear();
  Object.defineProperty(window, 'electron', {
    configurable: true,
    value: { isDesktop: true, auth: { clearAuth }, on: vi.fn(() => () => undefined) },
  });
});

afterEach(() => {
  Reflect.deleteProperty(window, 'electron');
});

describe('Desktop: an expired login', () => {
  it('clears the stored session as expired, not as a sign-out', async () => {
    authStoreHelpers.initializeEventListeners();
    window.dispatchEvent(new CustomEvent('auth:expired'));
    await vi.waitFor(() => expect(clearAuth).toHaveBeenCalledOnce());
    expect(clearAuth).toHaveBeenCalledWith('expired');
  });
});
