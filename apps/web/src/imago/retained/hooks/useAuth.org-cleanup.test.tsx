// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useAuth } from '@/hooks/useAuth';
import { useOrgReauthStore } from '@/stores/useOrgReauthStore';
import { DEVICE_STORE_TIMEOUT_MS } from '@/lib/auth/device-time-limit';
import { arrivedAtSignin, signinRouteFromHere } from '@/lib/auth/resolve-signin-next';

const mocks = vi.hoisted(() => ({ push: vi.fn(), endSession: vi.fn(), reset: vi.fn(), post: vi.fn(), native: false, signedIn: false }));
vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push: mocks.push, replace: vi.fn() }) }));
vi.mock('@/stores/useAuthStore', () => {
  const state = { user: null, isLoading: false, get isAuthenticated() { return mocks.signedIn; }, isRefreshing: false, hasHydrated: true, setHydrated: vi.fn(), endSession: mocks.endSession, setLoading: vi.fn() };
  return { useAuthStore: Object.assign((select: (value: typeof state) => unknown) => select(state), { getState: () => state }), authStoreHelpers: { loadSession: vi.fn(), shouldLoadSession: () => false, initializeEventListeners: vi.fn(), getSessionDuration: () => 0 } };
});
vi.mock('@/hooks/useTokenRefresh', () => ({ useTokenRefresh: () => ({ refreshToken: vi.fn(), startTokenRefresh: vi.fn(), stopTokenRefresh: vi.fn() }) }));
vi.mock('@/lib/auth/auth-fetch', () => ({ post: mocks.post, clearSessionCache: vi.fn() }));
vi.mock('@/lib/auth/platform-storage', () => ({ getPlatformStorage: () => ({ platform: 'web', getStoredSession: () => mocks.native ? new Promise(() => {}) : Promise.resolve(null), clearSession: () => new Promise(() => {}) }) }));
vi.mock('@/lib/capacitor-bridge', () => ({ hasNativeCapability: () => mocks.native, isCapacitorApp: () => false }));
vi.mock('@/lib/analytics', async () => ({ ...(await vi.importActual<object>('@/lib/analytics/device-fingerprint')), getDeviceName: vi.fn() }));
vi.mock('@/stores/useTabsStore', () => ({ useTabsStore: { setState: vi.fn() } }));
vi.mock('@/hooks/useDrive', () => ({ useDriveStore: { getState: () => ({ reset: mocks.reset }) } }));
vi.mock('@/imago/retained/stores/useHotkeyStore', () => ({ useHotkeyStore: { getState: () => ({ reset: mocks.reset }) } }));
vi.mock('swr', () => ({ mutate: vi.fn() }));
afterEach(() => { cleanup(); arrivedAtSignin(); localStorage.clear(); useOrgReauthStore.getState().dismiss(); vi.clearAllMocks(); });

describe('organization privacy on retained logout', () => {
  it('purges saved setup plans and pending org denials before the next person signs in', async () => {
    localStorage.setItem('pagespace.orgSetup.user.org', 'invitation addresses');
    localStorage.setItem('unrelated', 'keep');
    useOrgReauthStore.getState().report({ code: 'org_strong_sign_in_required', orgId: 'northwind' });
    const { result } = renderHook(useAuth);
    await act(() => result.current.actions.logout());
    expect(localStorage.getItem('pagespace.orgSetup.user.org')).toBeNull();
    expect(localStorage.getItem('unrelated')).toBe('keep');
    expect(useOrgReauthStore.getState().denials).toEqual([]);
    expect(mocks.endSession).toHaveBeenCalled();
    expect(mocks.push).toHaveBeenCalledWith('/auth/signin');
  });
});

describe('a device store that hangs', () => {
  afterEach(() => { mocks.native = false; vi.useRealTimers(); });

  it('is given up on, both to read and to clear, so logging out still reaches sign-in', async () => {
    mocks.native = true;
    vi.useFakeTimers();
    const { result } = renderHook(useAuth);
    let done = false;
    void result.current.actions.logout().then(() => { done = true; });
    // The store is loaded on demand between the two waits, so time passes until it is over.
    await act(async () => { for (let i = 0; i < 20 && !done; i++) await vi.advanceTimersByTimeAsync(DEVICE_STORE_TIMEOUT_MS / 2); });
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.push).toHaveBeenCalledWith('/auth/signin');
  });
});

describe('the screen open while someone logs out', () => {
  it('asks for sign-in without a way back to itself, until the form is up', async () => {
    window.history.replaceState(null, '', '/account/display');
    const asked: string[] = [];
    mocks.post.mockImplementation(async () => { asked.push(signinRouteFromHere()); });
    mocks.endSession.mockImplementation(() => asked.push(signinRouteFromHere()));
    const { result } = renderHook(useAuth);
    await act(() => result.current.actions.logout());
    arrivedAtSignin();
    asked.push(signinRouteFromHere());
    expect(asked).toEqual(['/auth/signin', '/auth/signin', '/auth/signin?next=%2Faccount%2Fdisplay']);
  });
});

describe('registering this browser as a device', () => {
  afterEach(() => { mocks.signedIn = false; mocks.post.mockReset(); });

  it.each([{ signsOut: false, kept: 'dt_new' }, { signsOut: true, kept: null }])('keeps the answer only while the person stays (signs out: $signsOut)', async ({ signsOut, kept }) => {
    mocks.signedIn = true;
    let answer: (value: { deviceToken: string }) => void = () => undefined;
    mocks.post.mockImplementation((url: string) => url === '/api/auth/device/register'
      ? new Promise((resolve) => { answer = resolve; })
      : Promise.resolve());
    const { result } = renderHook(useAuth);
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/auth/device/register', expect.anything()));
    if (signsOut) await act(() => result.current.actions.logout());
    await act(async () => { answer({ deviceToken: 'dt_new' }); });
    expect(localStorage.getItem('deviceToken')).toBe(kept);
  });

  it('goes on under the device id it is answered', async () => {
    mocks.signedIn = true;
    mocks.post.mockResolvedValue({ deviceToken: 'dt_new', deviceId: 'device-named' });
    renderHook(useAuth);
    await vi.waitFor(() => expect(localStorage.getItem('browser_device_id')).toBe('device-named'));
    expect(localStorage.getItem('deviceToken')).toBe('dt_new');
  });

  it.each([{ search: '', asks: false }, { search: '?auth=success', asks: true }])('with a token at hand asks only right after a sign-in ($search)', async ({ search, asks }) => {
    window.history.replaceState(null, '', `/account${search}`);
    localStorage.setItem('deviceToken', 'dt_held');
    mocks.signedIn = true;
    mocks.post.mockImplementation(async () => {
      localStorage.setItem('deviceToken', 'dt_refreshed');
      return { deviceToken: 'dt_held' };
    });
    renderHook(useAuth);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(mocks.post.mock.calls.map(([url]) => url)).toEqual(asks ? ['/api/auth/device/register'] : []);
    expect(localStorage.getItem('deviceToken')).toBe(asks ? 'dt_refreshed' : 'dt_held');
    window.history.replaceState(null, '', '/');
  });
});
