// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), refresh: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: mocks.fetchWithAuth, refreshAuthSession: mocks.refresh }));

import { RESTORE_STEP_TIMEOUT_MS, restoreNavigationCookie } from '../restore-navigation-cookie';

const SESSION = { sessionToken: 'ps_sess_live', csrfToken: null, deviceToken: 'ps_dev' };
const storeSession = vi.fn(async () => ({ success: true }));
const getSession = vi.fn(async (): Promise<typeof SESSION | null> => SESSION);

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'electron', { configurable: true, value: { auth: { getSession, storeSession } } });
  mocks.fetchWithAuth.mockResolvedValue(new Response(null, { status: 401 }));
});
afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(window, 'electron');
});

describe('restoreNavigationCookie', () => {
  it('stores the desktop session again when the server still accepts it, without spending a refresh', async () => {
    mocks.fetchWithAuth.mockResolvedValue(new Response(null, { status: 200 }));
    expect(await restoreNavigationCookie()).toBe('restored');
    expect(storeSession).toHaveBeenCalledWith(SESSION);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it.each([
    [{ success: true, shouldLogout: false }, 'restored'],
    [{ success: false, shouldLogout: true }, 'signed-out'],
    [{ success: false, shouldLogout: false }, 'unreachable'],
  ])('with a dead Bearer, turns a refresh answering %o into %s', async (answer, expected) => {
    mocks.refresh.mockResolvedValue(answer);
    expect(await restoreNavigationCookie()).toBe(expected);
    expect(storeSession).not.toHaveBeenCalled();
    expect(mocks.refresh).toHaveBeenCalledWith({ allowSignOut: false });
  });

  it('gives up on a connection that never answers', async () => {
    vi.useFakeTimers();
    mocks.fetchWithAuth.mockReturnValue(new Promise(() => {}));
    mocks.refresh.mockReturnValue(new Promise(() => {}));
    const result = restoreNavigationCookie();
    await vi.advanceTimersByTimeAsync(RESTORE_STEP_TIMEOUT_MS * 2);
    expect(await result).toBe('unreachable');
  });

  it.each([
    ['getSession', () => getSession.mockReturnValueOnce(new Promise(() => {}))],
    ['storeSession', () => storeSession.mockReturnValueOnce(new Promise(() => {}))],
  ])('does not wait forever on a desktop %s that never answers', async (_call, hang) => {
    vi.useFakeTimers();
    hang();
    mocks.fetchWithAuth.mockResolvedValue(new Response(null, { status: 200 }));
    mocks.refresh.mockResolvedValue({ success: false, shouldLogout: false });
    const result = restoreNavigationCookie();
    await vi.advanceTimersByTimeAsync(RESTORE_STEP_TIMEOUT_MS * 2);
    expect(await Promise.race([result, Promise.resolve('still waiting')])).toBe('unreachable');
  });

  it('refreshes when the desktop did not store the session, instead of claiming it did', async () => {
    mocks.fetchWithAuth.mockResolvedValue(new Response(null, { status: 200 }));
    storeSession.mockResolvedValueOnce({ success: false });
    mocks.refresh.mockResolvedValue({ success: true, shouldLogout: false });
    expect(await restoreNavigationCookie()).toBe('restored');
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it.each([
    ['a server error', () => mocks.fetchWithAuth.mockResolvedValue(new Response(null, { status: 503 }))],
    ['no connection', () => mocks.fetchWithAuth.mockRejectedValue(new TypeError('Failed to fetch'))],
  ])('offers another try, not sign-in, when %s hid whether the session is over', async (_why, fail) => {
    fail();
    // What the desktop refresh answers when it holds no device token.
    mocks.refresh.mockResolvedValue({ success: false, shouldLogout: true });
    expect(await restoreNavigationCookie()).toBe('unreachable');
  });

  it('refreshes in a browser, which has no desktop session to store', async () => {
    Reflect.deleteProperty(window, 'electron');
    mocks.refresh.mockResolvedValue({ success: true, shouldLogout: false });
    expect(await restoreNavigationCookie()).toBe('restored');
    expect(mocks.fetchWithAuth).not.toHaveBeenCalled();
  });
});
