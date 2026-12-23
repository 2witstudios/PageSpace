import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  useSigninRecovery,
  DEVICE_TOKEN_TIMEOUT_MS,
  CHECK_ME_TIMEOUT_MS,
  RECOVERY_FAILSAFE_TIMEOUT_MS,
} from '../useSigninRecovery';

// Shell-level coverage for the recovery effect. The DECISION branches live in
// signin-recovery.test.ts; here we assert the effects are wired to the right actions AND to the
// right platform-routed primitives (D1): check-me goes through fetchWithAuth (Bearer-attaching,
// refresh-on-401), and hasDeviceToken reads PLATFORM storage (safeStorage over IPC on desktop),
// never localStorage directly. We also cover the two subtleties the shell alone carries: it must
// not start before the redirect destination is resolved (readiness), and it must survive React
// StrictMode's dev mount probe.

const replace = vi.fn();
const replaceDocument = vi.fn();
const reloadDocument = vi.fn();
// landSignedIn's browser/native choice is tested on its own (lib/imago/__tests__/land-signed-in);
// here it stands in for the router so these tests keep asserting where the user lands.
vi.mock('@/lib/imago/land-signed-in', () => ({
  landSignedIn: (
    destination: string,
    options: { router: { push: (href: string) => void; replace: (href: string) => void }; history?: 'push' | 'replace' },
  ) => (options.history === 'push' ? options.router.push(destination) : options.router.replace(destination)),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
}));

const fetchWithAuth = vi.fn();
const refreshAuthSession = vi.fn();
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  refreshAuthSession: (...args: unknown[]) => refreshAuthSession(...args),
}));

// The platform-storage seam: desktop returns a session read from safeStorage over IPC, web from
// localStorage. The shell only ever touches it through getPlatformStorage().getStoredSession().
const getStoredSession = vi.fn();
let storagePlatform: 'web' | 'desktop' | 'ios' | 'android' = 'web';
vi.mock('@/lib/auth/platform-storage', () => ({
  getPlatformStorage: () => ({ platform: storagePlatform, getStoredSession }),
}));

let authFailedPermanently = false;
const endSession = vi.fn();
const rehydrate = vi.fn();
vi.mock('@/stores/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ authFailedPermanently, endSession }), persist: { rehydrate: () => rehydrate() } },
}));

// check-me result via fetchWithAuth('/api/auth/me').
function mockMe(ok: boolean) {
  fetchWithAuth.mockResolvedValue({ ok } as Response);
}

function mockBearerMe() {
  fetchWithAuth.mockImplementationOnce((_url, options) => {
    options?.onAuthMethod?.('bearer');
    return Promise.resolve(new Response(null, { status: 200 }));
  });
}

beforeEach(() => {
  replace.mockReset();
  replaceDocument.mockReset();
  reloadDocument.mockReset();
  fetchWithAuth.mockReset();
  refreshAuthSession.mockReset();
  getStoredSession.mockReset();
  endSession.mockReset();
  rehydrate.mockReset();
  getStoredSession.mockResolvedValue(null); // default: no device token
  storagePlatform = 'web';
  authFailedPermanently = false;
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  const documentLocation = window.location;
  vi.stubGlobal('location', {
    origin: documentLocation.origin,
    get href() { return documentLocation.href; },
    replace: replaceDocument,
    reload: reloadDocument,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useSigninRecovery', () => {
  it('shows the desktop form when a surviving Chromium cookie is the only credential', async () => {
    storagePlatform = 'desktop';
    mockMe(true);

    const { result } = renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(result.current.recovering).toBe(false));
    expect(replace).not.toHaveBeenCalled();
    expect(refreshAuthSession).not.toHaveBeenCalled();
  });

  it('allows one desktop recovery navigation when the next page returns to sign-in', async () => {
    storagePlatform = 'desktop';
    getStoredSession.mockResolvedValue({ sessionToken: 'fixture' });
    mockMe(true);

    const first = renderHook(() => useSigninRecovery('/d', true));
    await waitFor(() => expect(replace).toHaveBeenCalledOnce());
    first.unmount();

    const second = renderHook(() => useSigninRecovery('/d', true));
    await waitFor(() => expect(second.result.current.recovering).toBe(false));
    expect(replace).toHaveBeenCalledOnce();
  });

  it('repairs iOS navigation when check-me finds a bearer after the first Keychain read times out', async () => {
    vi.useFakeTimers();
    try {
      storagePlatform = 'ios';
      getStoredSession.mockReturnValue(new Promise(() => {}));
      mockBearerMe();
      fetchWithAuth.mockResolvedValueOnce(new Response(null, { status: 204 }));

      renderHook(() => useSigninRecovery('/d/deep', true));
      await act(() => vi.advanceTimersByTimeAsync(DEVICE_TOKEN_TIMEOUT_MS));

      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/api/auth/mobile/navigation-session',
        expect.objectContaining({ method: 'POST', maxRetries: 0 }),
      );
      expect(replaceDocument).toHaveBeenCalledWith('/d/deep');
      expect(replace).not.toHaveBeenCalled();
      expect(refreshAuthSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps legacy iOS cookie-only sessions on client navigation even if the earlier read found a bearer', async () => {
    storagePlatform = 'ios';
    getStoredSession.mockResolvedValue({ sessionToken: 'ps_sess_unavailable_to_fetch' });
    fetchWithAuth.mockImplementationOnce((_url, options) => {
      options?.onAuthMethod?.('cookie');
      return Promise.resolve(new Response(null, { status: 200 }));
    });

    renderHook(() => useSigninRecovery('/d/deep', true));

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d/deep'));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(replaceDocument).not.toHaveBeenCalled();
    expect(refreshAuthSession).not.toHaveBeenCalled();
  });

  it.each([null, 'dt_valid'])(
    'restores the iOS navigation cookie before requesting the rewritten deep link (device token: %s)',
    async (deviceToken) => {
      const deepLink = '/d/drv_abc/files/pg_xyz?tab=chat#message';
      window.history.replaceState(null, '', deepLink);
      storagePlatform = 'ios';
      getStoredSession.mockResolvedValue({ sessionToken: 'ps_sess_valid', deviceToken });
      let hasNavigationCookie = false;
      mockBearerMe();
      fetchWithAuth.mockImplementation(async (path) => {
        if (path === '/api/auth/mobile/navigation-session') {
          hasNavigationCookie = true;
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected request: ${path}`);
      });
      const page = vi.fn(() => hasNavigationCookie ? deepLink : '/auth/signin');
      reloadDocument.mockImplementation(page);
      replace.mockImplementation(page);

      renderHook(() => useSigninRecovery(deepLink, true));

      await waitFor(() => expect(page).toHaveReturnedWith(deepLink));
      expect(reloadDocument).toHaveBeenCalledTimes(1);
      expect(replaceDocument).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect(refreshAuthSession).not.toHaveBeenCalled();
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/api/auth/mobile/navigation-session',
        expect.objectContaining({ method: 'POST', maxRetries: 0 }),
      );
    },
  );

  it('shows the form if iOS cookie repair is refused even though check-me succeeds', async () => {
    storagePlatform = 'ios';
    getStoredSession.mockResolvedValue({ sessionToken: 'ps_sess_valid', deviceToken: 'dt_valid' });
    mockBearerMe();
    fetchWithAuth.mockResolvedValueOnce(new Response(null, { status: 503 }));

    const { result } = renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(result.current.recovering).toBe(false));
    expect(replaceDocument).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(refreshAuthSession).not.toHaveBeenCalled();
  });

  it('does not reload again when the WebView returns to sign-in after iOS cookie repair', async () => {
    storagePlatform = 'ios';
    getStoredSession.mockResolvedValue({ sessionToken: 'ps_sess_valid' });
    mockBearerMe();
    fetchWithAuth.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const nextPath = '/d/drv_abc?tab=chat';
    const first = renderHook(() => useSigninRecovery(nextPath, true));
    await waitFor(() => expect(replaceDocument).toHaveBeenCalledWith(nextPath));
    first.unmount();

    const { result } = renderHook(() => useSigninRecovery(nextPath, true), { wrapper: StrictMode });

    await waitFor(() => expect(result.current.recovering).toBe(false));
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(replaceDocument).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
  });

  it('bounds an iOS cookie repair that stalls and ignores a late success', async () => {
    vi.useFakeTimers();
    try {
      storagePlatform = 'ios';
      getStoredSession.mockResolvedValue({ sessionToken: 'ps_sess_valid' });
      mockBearerMe();
      let completeRepair: (response: Response) => void = () => {};
      fetchWithAuth.mockReturnValueOnce(new Promise<Response>((resolve) => {
        completeRepair = resolve;
      }));

      const { result } = renderHook(() => useSigninRecovery('/d', true));
      await act(() => vi.advanceTimersByTimeAsync(RECOVERY_FAILSAFE_TIMEOUT_MS));

      expect(result.current.recovering).toBe(false);
      expect(fetchWithAuth.mock.calls[1]?.[1].signal.aborted).toBe(true);

      await act(async () => completeRepair(new Response(null, { status: 204 })));
      expect(replaceDocument).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the iOS device refresh when the bearer is expired', async () => {
    storagePlatform = 'ios';
    getStoredSession.mockResolvedValue({ sessionToken: 'ps_sess_expired', deviceToken: 'dt_valid' });
    mockMe(false);
    refreshAuthSession.mockResolvedValue({ success: true, shouldLogout: false });

    renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(replaceDocument).toHaveBeenCalledWith('/d'));
    expect(refreshAuthSession).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('repairs the Android navigation cookie before loading Imago, which reads only the cookie', async () => {
    storagePlatform = 'android';
    getStoredSession.mockResolvedValue({ sessionToken: 'ps_sess_valid', deviceToken: 'dt_valid' });
    mockBearerMe();
    fetchWithAuth.mockResolvedValueOnce(new Response(null, { status: 204 }));

    const first = renderHook(() => useSigninRecovery('/imago', true));
    await waitFor(() => expect(replaceDocument).toHaveBeenCalledWith('/imago'));
    expect(fetchWithAuth).toHaveBeenCalledWith(
      '/api/auth/mobile/navigation-session',
      expect.objectContaining({ method: 'POST', maxRetries: 0 }),
    );
    expect(replace).not.toHaveBeenCalled();
    first.unmount();

    // Sent back to sign-in all the same: stop on the form instead of looping.
    const second = renderHook(() => useSigninRecovery('/imago', true));
    await waitFor(() => expect(second.result.current.recovering).toBe(false));
    expect(replaceDocument).toHaveBeenCalledTimes(1);
  });

  it.each(['ios', 'android'] as const)('keeps an emailed step-up grant out of storage on %s', async (platform) => {
    storagePlatform = platform;
    getStoredSession.mockResolvedValue({ sessionToken: 'ps_sess_valid' });
    mockBearerMe();
    fetchWithAuth.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const destination = '/d?reauthenticate=1#step_up_token=secret-grant';

    renderHook(() => useSigninRecovery(destination, true));

    await waitFor(() => expect(replaceDocument).toHaveBeenCalledWith(destination));
    expect(sessionStorage.length).toBe(1);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('secret-grant');
  });

  it('keeps cookie recovery on Android', async () => {
    storagePlatform = 'android';
    getStoredSession.mockResolvedValue({ sessionToken: 'ps_sess_valid', deviceToken: 'dt_valid' });
    mockMe(true);

    renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d'));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(replaceDocument).not.toHaveBeenCalled();
  });

  it('redirects to the next path when the session is already live', async () => {
    mockMe(true);

    const { result } = renderHook(() => useSigninRecovery('/d/deep', true));

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d/deep'));
    // Stays in the recovering state through the navigation so the form never flashes.
    expect(result.current.recovering).toBe(true);
    expect(endSession).not.toHaveBeenCalled();
  });

  it('defaults to /d when no next path is resolved', async () => {
    mockMe(true);

    renderHook(() => useSigninRecovery(undefined, true));

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d'));
  });

  it('checks the session through fetchWithAuth (Bearer-attaching), not raw fetch', async () => {
    mockMe(true);
    const rawFetch = vi.spyOn(globalThis, 'fetch');

    renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(fetchWithAuth).toHaveBeenCalledWith('/api/auth/me', expect.objectContaining({ credentials: 'include' }));
    expect(rawFetch).not.toHaveBeenCalled();
  });

  it('refreshes via the device token then redirects when the cookie is expired', async () => {
    mockMe(false);
    getStoredSession.mockResolvedValue({ deviceToken: 'dt_valid' });
    refreshAuthSession.mockResolvedValue({ success: true, shouldLogout: false });

    renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d'));
    expect(refreshAuthSession).toHaveBeenCalledTimes(1);
    expect(endSession).not.toHaveBeenCalled();
  });

  it('renders the form (no redirect) when the cookie is expired and there is no device token', async () => {
    mockMe(false);
    getStoredSession.mockResolvedValue(null);

    const { result } = renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(result.current.recovering).toBe(false));
    expect(replace).not.toHaveBeenCalled();
    expect(refreshAuthSession).not.toHaveBeenCalled();
    // The client is reset with the session.
    expect(endSession).toHaveBeenCalledTimes(1);
  });

  it('renders the form when the device-token refresh fails, without looping', async () => {
    mockMe(false);
    getStoredSession.mockResolvedValue({ deviceToken: 'dt_revoked' });
    refreshAuthSession.mockResolvedValue({ success: false, shouldLogout: true });

    const { result } = renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(result.current.recovering).toBe(false));
    expect(replace).not.toHaveBeenCalled();
    expect(refreshAuthSession).toHaveBeenCalledTimes(1);
    expect(endSession).toHaveBeenCalledTimes(1);
  });

  it('renders the form immediately when auth has permanently failed (no check-me, no loop)', async () => {
    authFailedPermanently = true;
    getStoredSession.mockResolvedValue({ deviceToken: 'dt_valid' });

    const { result } = renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(result.current.recovering).toBe(false));
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(endSession).toHaveBeenCalledTimes(1);
  });

  // ── D1 acceptance: native shells now run the SAME recovery machine ───────────────────────
  describe('desktop (native shell)', () => {
    beforeEach(() => {
      storagePlatform = 'desktop';
    });

    it('an authenticated check-me redirects — no signin form shown (acceptance #1)', async () => {
      // safeStorage holds a valid session; check-me succeeds so we never even need the token.
      getStoredSession.mockResolvedValue({ deviceToken: 'safe_dt' });
      mockMe(true);

      const { result } = renderHook(() => useSigninRecovery('/d/deep', true));

      await waitFor(() => expect(replace).toHaveBeenCalledWith('/d/deep'));
      expect(result.current.recovering).toBe(true); // stays recovering through the nav — no form
    });

    it('check-me carries a Bearer token (via fetchWithAuth) and hasDeviceToken reads platform storage (acceptance #2)', async () => {
      getStoredSession.mockResolvedValue({ deviceToken: 'safe_dt' });
      mockMe(true);

      renderHook(() => useSigninRecovery('/d', true));

      await waitFor(() => expect(replace).toHaveBeenCalled());
      // Bearer path: goes through the auth-fetch wrapper, never raw fetch.
      expect(fetchWithAuth).toHaveBeenCalledWith('/api/auth/me', expect.objectContaining({ credentials: 'include' }));
      // Device token read from PLATFORM storage (safeStorage over IPC on desktop) — the shell's
      // only token source is getPlatformStorage().getStoredSession(), not a raw localStorage read.
      expect(getStoredSession).toHaveBeenCalled();
    });

    it('a successful device refresh redirects to /d (acceptance #3)', async () => {
      getStoredSession.mockResolvedValue({ deviceToken: 'safe_dt' });
      mockMe(false); // cookie/session gone
      refreshAuthSession.mockResolvedValue({ success: true, shouldLogout: false });

      renderHook(() => useSigninRecovery('/d', true));

      await waitFor(() => expect(replace).toHaveBeenCalledWith('/d'));
      expect(fetchWithAuth).toHaveBeenCalledWith('/api/auth/me', expect.objectContaining({ maxRetries: 0 }));
      expect(refreshAuthSession.mock.calls).toEqual([[{ allowSignOut: false }]]);
    });

    it('NO redirect loop: when genuinely unauthenticated, authFailedPermanently wins and the form is shown (acceptance #4)', async () => {
      // The loop-guard must short-circuit BEFORE any check-me/refresh — proving it, not the
      // absence of a token, is what stops the check-me→refresh→bounce loop on desktop.
      authFailedPermanently = true;
      getStoredSession.mockResolvedValue({ deviceToken: 'safe_dt' });

      const { result } = renderHook(() => useSigninRecovery('/d', true));

      await waitFor(() => expect(result.current.recovering).toBe(false));
      expect(fetchWithAuth).not.toHaveBeenCalled();
      expect(refreshAuthSession).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
    });

    it('shows the form when unauthenticated with no recoverable token (terminates, no loop)', async () => {
      mockMe(false);
      getStoredSession.mockResolvedValue({ deviceToken: null });

      const { result } = renderHook(() => useSigninRecovery('/d', true));

      await waitFor(() => expect(result.current.recovering).toBe(false));
      expect(replace).not.toHaveBeenCalled();
      expect(refreshAuthSession).not.toHaveBeenCalled();
    });
  });

  // ── Web regression: behavior is identical to before D1 ───────────────────────────────────
  it('web: expired cookie + valid device token still refreshes and redirects (acceptance #5)', async () => {
    storagePlatform = 'web';
    mockMe(false);
    getStoredSession.mockResolvedValue({ deviceToken: 'dt_valid' });
    refreshAuthSession.mockResolvedValue({ success: true, shouldLogout: false });

    renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d'));
    expect(refreshAuthSession).toHaveBeenCalledTimes(1);
  });

  it('does not start recovery until ready — no check-me while the destination is unresolved', async () => {
    mockMe(true);

    renderHook(() => useSigninRecovery(undefined, false));

    // Give any (incorrectly-scheduled) effect a chance to run.
    await Promise.resolve();
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('redirects to the deep link resolved after mount, not the default dashboard', async () => {
    // Mirrors the middleware-rewrite flow: nextPath is undefined until browserPath resolves,
    // at which point `ready` flips true and the resolved deep link is available.
    mockMe(true);

    const { rerender } = renderHook(
      ({ nextPath, ready }: { nextPath: string | undefined; ready: boolean }) =>
        useSigninRecovery(nextPath, ready),
      { initialProps: { nextPath: undefined as string | undefined, ready: false } },
    );

    // First render: destination not yet known, recovery must not have started.
    await Promise.resolve();
    expect(replace).not.toHaveBeenCalled();

    // browserPath resolves → ready flips true with the recovered deep link.
    rerender({ nextPath: '/d/drv_abc/files/pg_xyz', ready: true });

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d/drv_abc/files/pg_xyz'));
    expect(replace).not.toHaveBeenCalledWith('/d');
  });

  it('fails open to the form if the device-token refresh rejects (never strands on loading)', async () => {
    // The driver is best-effort: a thrown rejection anywhere must fall back to the form
    // rather than leave the page stuck on the loading state forever.
    mockMe(false);
    getStoredSession.mockResolvedValue({ deviceToken: 'dt_valid' });
    refreshAuthSession.mockRejectedValue(new Error('boom'));

    const { result } = renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(result.current.recovering).toBe(false));
    expect(replace).not.toHaveBeenCalled();
  });

  it('fails open to the form if the check-me fetch itself rejects', async () => {
    fetchWithAuth.mockRejectedValue(new Error('network down'));

    const { result } = renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(result.current.recovering).toBe(false));
    expect(replace).not.toHaveBeenCalled();
  });

  it('shows the form when the reset fails, as it does when storage is full', async () => {
    mockMe(false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    endSession.mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    const { result } = renderHook(() => useSigninRecovery('/d', true));
    await waitFor(() => expect(result.current.recovering).toBe(false));
  });

  it('goes by what another browser tab stored since: a sign-in there ends a permanent failure here', async () => {
    authFailedPermanently = true;
    rehydrate.mockImplementation(() => { authFailedPermanently = false; });
    mockMe(true);
    renderHook(() => useSigninRecovery('/d', true));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d'));
    expect(endSession).not.toHaveBeenCalled();
  });

  it('runs recovery only once even if the component re-renders while ready stays true', async () => {
    mockMe(false);

    const { rerender, result } = renderHook(
      ({ n }: { n: number }) => useSigninRecovery(`/d?r=${n}`, true),
      { initialProps: { n: 1 } },
    );

    await waitFor(() => expect(result.current.recovering).toBe(false));
    // A re-render with ready still true (e.g. a searchParams-driven update) must not re-run.
    rerender({ n: 2 });
    await Promise.resolve();

    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('never hangs forever if getStoredSession never resolves (iOS Keychain hang regression)', async () => {
    // Reproduces the reported bug: a hung native Keychain read used to leave `recovering`
    // stuck `true` forever, stranding the user on the "Welcome back / Loading..." screen.
    vi.useFakeTimers();
    try {
      mockMe(false);
      getStoredSession.mockReturnValue(new Promise(() => {})); // never resolves

      const { result } = renderHook(() => useSigninRecovery('/d', true));

      expect(result.current.recovering).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEVICE_TOKEN_TIMEOUT_MS);
      });

      expect(result.current.recovering).toBe(false);
      expect(replace).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
    expect(endSession).toHaveBeenCalledTimes(1);
  });

  it('completes recovery under React StrictMode (does not get stuck on loading)', async () => {
    mockMe(false); // unrecoverable → terminal 'show-form' → recovering flips false

    const { result } = renderHook(() => useSigninRecovery('/d', true), {
      wrapper: StrictMode,
    });

    // Under StrictMode the effect is set up, torn down, then set up again on mount. The
    // second run must complete rather than being stranded by a latched guard.
    await waitFor(() => expect(result.current.recovering).toBe(false));
  });

  // ── Round 2: raw fetch() calls in this chain had NO timeout at all ───────────────────────
  it('never hangs if the check-me fetch never resolves (network stall regression)', async () => {
    // Reproduces a true network stall (no rejection, no resolution — e.g. iOS cold-launch
    // before the network stack is up). Mimics real fetch()'s AbortController contract: the
    // request promise only settles when the signal fires.
    vi.useFakeTimers();
    try {
      fetchWithAuth.mockImplementation(
        (_url: string, options?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      );
      getStoredSession.mockResolvedValue(null); // no device token → terminal show-form

      const { result } = renderHook(() => useSigninRecovery('/d', true));

      expect(result.current.recovering).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CHECK_ME_TIMEOUT_MS);
      });

      expect(result.current.recovering).toBe(false);
      expect(replace).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('control: a fast check-me success is unaffected by the new timeout', async () => {
    mockMe(true);

    const { result } = renderHook(() => useSigninRecovery('/d', true));

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d'));
    expect(result.current.recovering).toBe(true); // still recovering through the nav
  });

  it('the failsafe timer flips recovering to false even if a hang bypasses every individual guard', async () => {
    // hasDeviceToken and checkMeAuthenticated each carry their own timeout, but this proves
    // the failsafe is a true backstop: fetchWithAuth here never settles and never observes the
    // abort signal, simulating a hang neither of the two dedicated guards catches. Only the
    // unconditional failsafe timer can save the page in that case.
    vi.useFakeTimers();
    try {
      getStoredSession.mockReturnValue(new Promise(() => {}));
      fetchWithAuth.mockReturnValue(new Promise(() => {}));

      const { result } = renderHook(() => useSigninRecovery('/d', true));

      expect(result.current.recovering).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(RECOVERY_FAILSAFE_TIMEOUT_MS);
      });

      expect(result.current.recovering).toBe(false);
      expect(replace).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('control: the failsafe does not misfire mid-chain on a legitimately slow (not hung) full recovery', async () => {
    // The failsafe budget must cover the FULL bearer-platform chain, not just hasDeviceToken +
    // checkMeAuthenticated: check-me failing routes to a device-token refresh, whose own
    // AuthFetch-side timeout (Keychain read + refresh POST) adds up to another ~11s on top.
    // Each step here resolves just under its own guard's deadline — genuinely slow, never
    // hung — so the failsafe (25s) must not fire before the chain's own ~21.7s completes.
    vi.useFakeTimers();
    try {
      const delayedResolve = <T,>(value: T, ms: number) =>
        new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

      getStoredSession.mockImplementation(() => delayedResolve({ deviceToken: 'dt_valid' }, 2900));
      fetchWithAuth.mockImplementation(() => delayedResolve({ ok: false } as Response, 7900));
      refreshAuthSession.mockImplementation(() =>
        delayedResolve({ success: true, shouldLogout: false }, 10900),
      );

      const { result } = renderHook(() => useSigninRecovery('/d', true));

      // Just before the chain's own ~21.7s completion: still legitimately in progress.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2900 + 7900 + 10800);
      });
      expect(replace).not.toHaveBeenCalled();
      expect(result.current.recovering).toBe(true);

      // The chain completes on its own, well before the 25s failsafe deadline.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(replace).toHaveBeenCalledWith('/d');
      expect(result.current.recovering).toBe(true); // stays true through the nav

      // The navigation returned but the sign-in screen stayed mounted, as it does when
      // middleware serves the same rewrite again. The loading state still has a deadline.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RECOVERY_FAILSAFE_TIMEOUT_MS);
      });
      expect(replace).toHaveBeenCalledTimes(1);
      expect(result.current.recovering).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a refresh that resolves AFTER the failsafe already gave up must not redirect out from under the form', async () => {
    // Defense-in-depth for the platforms whose device-token refresh has no timeout of its own
    // yet (web's refreshWebSession, desktop's attemptDesktopDeviceRefresh — both deferred
    // follow-ups). If one of those truly hangs past the failsafe, the user sees the form; if
    // the hung call THEN eventually resolves successfully, it must not yank them into a
    // surprise navigation after they've already started looking at (or filling in) the form.
    vi.useFakeTimers();
    try {
      mockMe(false);
      getStoredSession.mockResolvedValue({ deviceToken: 'dt_valid' });

      let resolveRefresh: ((result: { success: boolean; shouldLogout: boolean }) => void) | undefined;
      refreshAuthSession.mockReturnValue(
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
      );

      const { result } = renderHook(() => useSigninRecovery('/d', true));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(RECOVERY_FAILSAFE_TIMEOUT_MS);
      });
      expect(result.current.recovering).toBe(false);
      expect(replace).not.toHaveBeenCalled();

      // The stuck refresh finally settles, long after the failsafe already showed the form.
      await act(async () => {
        resolveRefresh?.({ success: true, shouldLogout: false });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(replace).not.toHaveBeenCalled();
      expect(result.current.recovering).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
