import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { toast } from 'sonner';

/**
 * The desktop web-OAuth branch forwards an exchange state to the sign-in route
 * only when the shell exposes `beginBoundExchange`. A shell without that bridge
 * receives no exchangeState and signs in as it does today; a present bridge that
 * returns nothing is treated as a retryable error rather than continuing.
 */

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/lib/desktop-auth', () => ({ isDesktopPlatform: () => true }));
vi.mock('@/lib/auth/desktop-shell', () => ({
  currentDesktopShell: () => undefined,
  DESKTOP_SHELLS: ['pagespace', 'coder'],
}));
// Force the web-OAuth (openExternal) path rather than the native SDK.
vi.mock('@/lib/native-google-auth', () => ({
  isNativeGoogleAuthAvailable: () => false,
  signInWithGoogle: vi.fn(),
}));
vi.mock('@/lib/native-apple-auth', () => ({
  isNativeAppleAuthAvailable: () => false,
  signInWithApple: vi.fn(),
}));
vi.mock('@/lib/imago/land-signed-in', () => ({ landSignedIn: vi.fn() }));

import { useOAuthSignIn } from '../useOAuthSignIn';

function stubElectron(auth: Record<string, unknown>) {
  Object.defineProperty(window, 'electron', {
    // `on` returns an unsubscribe fn; the waiting hook registers an auth-error
    // listener after openExternal, so the success path needs it present.
    value: { isDesktop: true, on: vi.fn(() => vi.fn()), auth },
    writable: true,
    configurable: true,
  });
}

function lastPostBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const call = fetchMock.mock.calls.at(-1)!;
  return JSON.parse((call[1] as RequestInit).body as string);
}

describe('useOAuthSignIn: desktop exchange-state forwarding', () => {
  const originalFetch = global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  const openExternal = vi.fn().mockResolvedValue({ success: true });
  const getDeviceInfo = vi.fn().mockResolvedValue({ deviceId: 'dev-1', deviceName: 'My Mac' });

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ url: 'https://accounts.google.com/o/oauth2/auth?x=1' }), { status: 200 }),
    );
    global.fetch = fetchMock as unknown as typeof global.fetch;
    openExternal.mockResolvedValue({ success: true });
    getDeviceInfo.mockResolvedValue({ deviceId: 'dev-1', deviceName: 'My Mac' });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    delete window.electron;
  });

  it('forwards exchangeState, in order begin -> POST -> openExternal, with no error', async () => {
    const beginBoundExchange = vi.fn().mockResolvedValue('bound-state-123');
    stubElectron({ getDeviceInfo, openExternal, beginBoundExchange });

    const { result } = renderHook(() => useOAuthSignIn());
    await act(async () => {
      await result.current.handleGoogleSignIn();
    });

    expect(beginBoundExchange).toHaveBeenCalledTimes(1);
    expect(lastPostBody(fetchMock).exchangeState).toBe('bound-state-123');
    expect(openExternal).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/auth?x=1');
    // The state is recorded before the sign-in POST, and the provider opens last.
    const beginOrder = beginBoundExchange.mock.invocationCallOrder[0];
    const postOrder = fetchMock.mock.invocationCallOrder[0];
    const openOrder = openExternal.mock.invocationCallOrder[0];
    expect(beginOrder).toBeLessThan(postOrder);
    expect(postOrder).toBeLessThan(openOrder);
    // The success path reports no error.
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('sends no exchangeState when the shell lacks beginBoundExchange', async () => {
    // A shell that exposes beginExchange but not beginBoundExchange.
    stubElectron({ getDeviceInfo, openExternal, beginExchange: vi.fn().mockResolvedValue('x') });

    const { result } = renderHook(() => useOAuthSignIn());
    await act(async () => {
      await result.current.handleGoogleSignIn();
    });

    expect(lastPostBody(fetchMock)).not.toHaveProperty('exchangeState');
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('surfaces a retryable error (no sign-in request) when beginBoundExchange returns null', async () => {
    // The capability is present, so a null state means the flow was not recorded
    // (e.g. untrusted sender). Rather than quietly downgrade to an unbound
    // sign-in, the hook stops and reports a retryable error.
    const beginBoundExchange = vi.fn().mockResolvedValue(null);
    stubElectron({ getDeviceInfo, openExternal, beginBoundExchange });

    const { result } = renderHook(() => useOAuthSignIn());
    await act(async () => {
      await result.current.handleGoogleSignIn();
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });

  it('surfaces a retryable error when beginBoundExchange throws', async () => {
    const beginBoundExchange = vi.fn().mockRejectedValue(new Error('bridge failure'));
    stubElectron({ getDeviceInfo, openExternal, beginBoundExchange });

    const { result } = renderHook(() => useOAuthSignIn());
    await act(async () => {
      await result.current.handleGoogleSignIn();
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });
});

describe('useOAuthSignIn: desktop auth-error return messages', () => {
  const originalFetch = global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  const openExternal = vi.fn().mockResolvedValue({ success: true });
  const getDeviceInfo = vi.fn().mockResolvedValue({ deviceId: 'dev-1', deviceName: 'My Mac' });
  // Capture the callback the hook registers for the 'auth-error' return event.
  let authErrorHandler: ((...args: unknown[]) => void) | undefined;

  function stubElectronCapturing(auth: Record<string, unknown>) {
    const on = vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === 'auth-error') authErrorHandler = handler;
      return vi.fn();
    });
    Object.defineProperty(window, 'electron', {
      value: { isDesktop: true, on, auth },
      writable: true,
      configurable: true,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authErrorHandler = undefined;
    fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ url: 'https://accounts.google.com/o/oauth2/auth?x=1' }), { status: 200 }),
    );
    global.fetch = fetchMock as unknown as typeof global.fetch;
    openExternal.mockResolvedValue({ success: true });
    getDeviceInfo.mockResolvedValue({ deviceId: 'dev-1', deviceName: 'My Mac' });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    delete window.electron;
  });

  async function startExternalSignIn() {
    const beginBoundExchange = vi.fn().mockResolvedValue('bound-state-123');
    stubElectronCapturing({ getDeviceInfo, openExternal, beginBoundExchange });
    const { result } = renderHook(() => useOAuthSignIn());
    await act(async () => {
      await result.current.handleGoogleSignIn();
    });
    // The listener is registered only after the browser is opened.
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(authErrorHandler).toBeDefined();
  }

  it('turns a known error code from the return into its sign-in sentence', async () => {
    await startExternalSignIn();
    act(() => {
      authErrorHandler!({ error: 'rate_limit' });
    });
    expect(toast.error).toHaveBeenCalledWith('Too many login attempts. Please try again later.');
  });

  it('leaves a full-sentence error from the return unchanged', async () => {
    await startExternalSignIn();
    const sentence = 'We could not confirm this sign-in. Please start again from the app.';
    act(() => {
      authErrorHandler!({ error: sentence });
    });
    expect(toast.error).toHaveBeenCalledWith(sentence);
  });

  it('falls back to a generic message when the return carries no error', async () => {
    await startExternalSignIn();
    act(() => {
      authErrorHandler!({});
    });
    expect(toast.error).toHaveBeenCalledWith('Authentication failed');
  });
});
