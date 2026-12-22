import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * In PageSpace Desktop, a device token the server refuses (401 at
 * `/api/auth/device/refresh`) ends the login on its own: nobody signed out.
 * Clearing the stored session must say so, so Desktop keeps the computers
 * paired to it connected on their own machine keys.
 */

vi.mock('@/imago/retained/lib/logging/client-logger', () => ({
  createClientLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('@/imago/retained/lib/capacitor-bridge', () => ({
  isNativeApp: () => false,
}));

const clearSession = vi.fn().mockResolvedValue(undefined);

vi.mock('@/imago/retained/lib/auth/platform-storage', () => ({
  getPlatformStorage: () => ({
    platform: 'desktop',
    getSessionToken: vi.fn().mockResolvedValue(null),
    getStoredSession: vi.fn().mockResolvedValue({ sessionToken: 'ps_sess', csrfToken: null, deviceId: 'dev_1', deviceToken: 'ps_dev' }),
    storeSession: vi.fn().mockResolvedValue(undefined),
    clearSession,
    getDeviceId: vi.fn().mockResolvedValue('dev_1'),
    getDeviceInfo: vi.fn().mockResolvedValue({ deviceId: 'dev_1', userAgent: 'ua' }),
    usesBearer: vi.fn().mockReturnValue(true),
    dispatchAuthEvent: vi.fn(),
  }),
}));

type RefreshInternals = {
  refreshBearerSession: () => Promise<{ success: boolean; shouldLogout: boolean }>;
};

describe('refreshBearerSession in Desktop: a refused device token', () => {
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    vi.resetModules();
    clearSession.mockClear();
    originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 401 })) as unknown as typeof global.fetch;
    Object.defineProperty(global, 'window', {
      value: { dispatchEvent: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
      writable: true,
    });
    delete (globalThis as typeof globalThis & { [key: symbol]: unknown })[Symbol.for('pagespace.authfetch.singleton')];
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('clears the stored session as expired, so Desktop keeps paired computers connected', async () => {
    const { AuthFetch } = await import('../auth-fetch');
    const result = await (new AuthFetch() as unknown as RefreshInternals).refreshBearerSession();
    expect(result).toEqual({ success: false, shouldLogout: true });
    expect(clearSession).toHaveBeenCalledWith('expired');
  });
});
