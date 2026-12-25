import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logging/client-logger', () => ({
  createClientLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/analytics/device-fingerprint', () => ({
  getOrCreateDeviceId: () => 'device-1',
}));

const platform = vi.hoisted(() => ({ name: 'web' as 'web' | 'ios' | 'desktop' }));
const storeSession = vi.hoisted(() => vi.fn());
const clearSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/platform-storage', () => ({
  getPlatformStorage: () => ({
    platform: platform.name,
    getSessionToken: async () => null,
    getStoredSession: async () => ({ sessionToken: 'old', csrfToken: null, deviceId: 'device-1', deviceToken: 'dt_old' }),
    storeSession,
    clearSession,
    getDeviceInfo: async () => ({ deviceId: 'device-1', userAgent: 'ua' }),
    usesBearer: () => platform.name !== 'web',
    dispatchAuthEvent: vi.fn(),
  }),
  resetPlatformStorage: vi.fn(),
}));

const PLATFORMS = ['web', 'ios', 'desktop'] as const;
const renewed = () => Response.json({ sessionToken: 'new', csrfToken: 'csrf', deviceToken: 'dt_new' });

describe('signing out and session refresh', () => {
  const storage = new Map<string, string>();
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    fetchMock.mockReset();
    clearSession.mockReset();
    storeSession.mockReset().mockResolvedValue(undefined);
    storage.clear();
    storage.set('deviceToken', 'dt_old');
    const localStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    };
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', {
      localStorage,
      dispatchEvent: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      electron: {
        on: vi.fn(() => () => undefined),
        auth: {
          getSession: async () => ({ sessionToken: 'old', deviceToken: 'dt_old' }),
          getDeviceInfo: async () => ({ deviceId: 'device-1', userAgent: 'ua', appVersion: '1.0.0' }),
          storeSession,
        },
      },
    });
    delete (globalThis as typeof globalThis & { [key: symbol]: unknown })[Symbol.for('pagespace.authfetch.singleton')];
  });

  afterEach(() => vi.unstubAllGlobals());

  const load = async () => {
    const { AuthFetch } = await import('../auth-fetch');
    const { leaveWithoutReturn } = await import('../resolve-signin-next');
    return { authFetch: new AuthFetch(), leaveWithoutReturn };
  };
  const kept = () => (platform.name === 'web' ? storage.get('deviceToken') === 'dt_new' : storeSession.mock.calls.length > 0);

  it.each(PLATFORMS)('%s: a refresh keeps its answer while the person stays', async (name) => {
    platform.name = name;
    fetchMock.mockImplementation(async () => renewed());
    const { authFetch } = await load();

    expect(await authFetch.refreshAuthSession()).toEqual({ success: true, shouldLogout: false });
    expect(kept()).toBe(true);
  });

  it.each(PLATFORMS)('%s: no refresh starts once signing out has begun', async (name) => {
    platform.name = name;
    const { authFetch, leaveWithoutReturn } = await load();
    leaveWithoutReturn();

    expect(await authFetch.refreshAuthSession()).toEqual({ success: false, shouldLogout: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a 401 while signing out is answered as it is, with no refresh', async () => {
    platform.name = 'web';
    fetchMock.mockImplementation(async () => new Response(null, { status: 401 }));
    const { authFetch, leaveWithoutReturn } = await load();
    leaveWithoutReturn();

    await authFetch.fetch('/api/pages/p1').catch(() => undefined);

    expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('refresh'))).toEqual([]);
  });

  it.each(PLATFORMS)('%s: a refresh refused after a sign-out asks for no second logout', async (name) => {
    platform.name = name;
    let answer: (response: Response) => void = () => undefined;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const { authFetch, leaveWithoutReturn } = await load();

    const refresh = authFetch.refreshAuthSession();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    leaveWithoutReturn();
    answer(Response.json({ reason: 'invalid_device_token' }, { status: 401 }));

    expect(await refresh).toEqual({ success: false, shouldLogout: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(clearSession).not.toHaveBeenCalled();
  });

  it.each(PLATFORMS)('%s: the answer of a refresh already running is not kept after a sign-out', async (name) => {
    platform.name = name;
    let answer: (response: Response) => void = () => undefined;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const { authFetch, leaveWithoutReturn } = await load();

    const refresh = authFetch.refreshAuthSession();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    leaveWithoutReturn();
    answer(renewed());

    expect(await refresh).toEqual({ success: false, shouldLogout: false });
    expect(kept()).toBe(false);
  });
});
