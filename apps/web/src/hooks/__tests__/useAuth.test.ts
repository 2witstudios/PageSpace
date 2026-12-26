/**
 * useAuth Hook Tests
 * Tests for authentication hook integration with auth store
 *
 * These tests validate observable behavior:
 * - Hook returns correct auth state from store
 * - Actions trigger appropriate state transitions
 * - Error states are properly exposed
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

type AuthUser = {
  id: string;
  name?: string;
  email?: string;
  deviceToken?: string;
};

type MockAuthStoreState = {
  user: AuthUser | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  isRefreshing: boolean;
  hasHydrated: boolean;
  authFailedPermanently: boolean;
  _authPromise: Promise<void> | null;
  setUser: ReturnType<typeof vi.fn<(user: AuthUser | null) => void>>;
  setLoading: ReturnType<typeof vi.fn<(loading: boolean) => void>>;
  setHydrated: ReturnType<typeof vi.fn<(hydrated: boolean) => void>>;
  setAuthFailedPermanently: ReturnType<typeof vi.fn<(failed: boolean) => void>>;
  startSession: ReturnType<typeof vi.fn<() => void>>;
  endSession: ReturnType<typeof vi.fn<() => void>>;
};

// Create hoisted mocks with state simulation
const {
  mockPush,
  mockPost,
  mockClearSessionCache,
  mockGetOrCreateDeviceId,
  mockGetDeviceName,
  mockRefreshToken,
  mockStartTokenRefresh,
  mockStopTokenRefresh,
  mockAuthStore,
  mockLoadSession,
  mockGetSessionDuration,
  mockShouldLoadSession,
  mockInitializeEventListeners,
} = vi.hoisted(() => {
  const store: MockAuthStoreState = {
    user: null,
    isLoading: false,
    isAuthenticated: false,
    isRefreshing: false,
    hasHydrated: true,
    authFailedPermanently: false,
    _authPromise: null,
    // Simulate actual state transitions
    setUser: vi.fn<(user: AuthUser | null) => void>((user) => {
      store.user = user;
      store.isAuthenticated = !!user;
    }),
    setLoading: vi.fn<(loading: boolean) => void>((loading) => {
      store.isLoading = loading;
    }),
    setHydrated: vi.fn<(hydrated: boolean) => void>((hydrated) => {
      store.hasHydrated = hydrated;
    }),
    setAuthFailedPermanently: vi.fn<(failed: boolean) => void>((failed) => {
      store.authFailedPermanently = failed;
    }),
    startSession: vi.fn<() => void>(),
    endSession: vi.fn<() => void>(() => {
      store.user = null;
      store.isAuthenticated = false;
    }),
  };

  return {
    mockPush: vi.fn(),
    mockPost: vi.fn(),
    mockClearSessionCache: vi.fn(),
    mockGetOrCreateDeviceId: vi.fn(() => 'device-123'),
    mockGetDeviceName: vi.fn(() => 'Test Device'),
    mockRefreshToken: vi.fn(),
    mockStartTokenRefresh: vi.fn(),
    mockStopTokenRefresh: vi.fn(),
    mockAuthStore: store,
    mockLoadSession: vi.fn(),
    mockGetSessionDuration: vi.fn(() => 0),
    mockShouldLoadSession: vi.fn(() => false),
    mockInitializeEventListeners: vi.fn(),
  };
});

// Mock dependencies with hoisted mocks
const { mockClearNativeSession, mockGetStoredSession, bridgeState } = vi.hoisted(() => ({
  mockClearNativeSession: vi.fn(async () => {}),
  mockGetStoredSession: vi.fn(async () => null),
  bridgeState: { failsToLoad: false },
}));

// The capability lookup is a dynamic import inside logout's `finally`. A getter
// that throws stands in for a chunk that will not load: the destructure at the
// call site raises exactly as a rejected import would.
vi.mock('@/lib/capacitor-bridge', () => ({
  get hasNativeCapability() {
    if (bridgeState.failsToLoad) throw new Error('Loading chunk failed');
    return (capability: string) => capability === 'secureStore' && isNativeMock;
  },
}));

let isNativeMock = false;

// Logout has to clear the native secure store on every platform that has one.
// Android writes to the same keychain under the same key as iOS, so this is
// mocked at the platform-storage seam rather than at the iOS module.
vi.mock('@/lib/auth/platform-storage', () => ({
  getPlatformStorage: () => ({
    platform: 'android' as const,
    clearSession: mockClearNativeSession,
    getStoredSession: mockGetStoredSession,
  }),
}));

vi.mock('@/imago/retained-adapters/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock('@/lib/auth/auth-fetch', () => ({
  post: (...args: unknown[]) => mockPost(...args),
  clearSessionCache: () => mockClearSessionCache(),
}));

vi.mock('@/lib/analytics', () => ({
  getOrCreateDeviceId: () => mockGetOrCreateDeviceId(),
  getDeviceName: () => mockGetDeviceName(),
  keepDeviceId: vi.fn(),
}));

vi.mock('@/hooks/useTokenRefresh', () => ({
  useTokenRefresh: () => ({
    refreshToken: mockRefreshToken,
    startTokenRefresh: mockStartTokenRefresh,
    stopTokenRefresh: mockStopTokenRefresh,
  }),
}));

vi.mock('@/stores/useAuthStore', () => {
  const useAuthStoreMock = vi.fn(<T,>(selector?: (s: typeof mockAuthStore) => T): T | typeof mockAuthStore => {
    if (typeof selector === 'function') {
      return selector(mockAuthStore);
    }
    return mockAuthStore;
  }) as unknown as {
    <T>(selector?: (s: typeof mockAuthStore) => T): T | typeof mockAuthStore;
    getState: () => typeof mockAuthStore;
  };
  useAuthStoreMock.getState = () => mockAuthStore;

  return {
    useAuthStore: useAuthStoreMock,
    authStoreHelpers: {
      loadSession: mockLoadSession,
      getSessionDuration: mockGetSessionDuration,
      shouldLoadSession: mockShouldLoadSession,
      initializeEventListeners: mockInitializeEventListeners,
    },
  };
});

// Import after mocks
import { useAuth } from '../useAuth';

// Mock localStorage
const mockLocalStorage = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: vi.fn((key: string) => store[key] || null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value; }),
    removeItem: vi.fn((key: string) => { delete store[key]; }),
    clear: vi.fn(() => { store = {}; }),
    key: vi.fn((index: number) => Object.keys(store)[index] ?? null),
    get length() { return Object.keys(store).length; },
  };
})();
Object.defineProperty(global, 'localStorage', {
  value: mockLocalStorage,
  configurable: true,
  writable: true,
});

const originalFetch = global.fetch;

describe('useAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLocalStorage.clear();

    // Seed deviceToken to prevent lazy device registration from firing
    // (tests that need to verify registration behavior should clear this)
    mockLocalStorage.setItem('deviceToken', 'ps_dev_existing_token');

    // Reset mock auth store state
    mockAuthStore.user = null;
    mockAuthStore.isLoading = false;
    mockAuthStore.isAuthenticated = false;
    mockAuthStore.isRefreshing = false;
    mockAuthStore.hasHydrated = true;
    mockAuthStore.authFailedPermanently = false;
    mockAuthStore._authPromise = null;
    mockShouldLoadSession.mockReturnValue(false);

    global.fetch = vi.fn();
  });

  afterEach(() => {
    vi.clearAllMocks();
    global.fetch = originalFetch;
  });

  describe('initial state', () => {
    it('given no user in store, should return unauthenticated state', () => {
      const { result } = renderHook(() => useAuth());

      // Observable: hook exposes store state
      expect(result.current.user).toBeNull();
      expect(result.current.isAuthenticated).toBe(false);
    });

    it('given user in store, should return authenticated state', () => {
      const userData = { id: 'user-123', name: 'Test User', email: 'test@example.com' };
      mockAuthStore.user = userData;
      mockAuthStore.isAuthenticated = true;

      const { result } = renderHook(() => useAuth());

      // Observable: hook exposes stored user
      expect(result.current.user).toEqual(userData);
      expect(result.current.isAuthenticated).toBe(true);
    });

    it('given loading state, should return isLoading=true', () => {
      mockAuthStore.isLoading = true;

      const { result } = renderHook(() => useAuth());

      expect(result.current.isLoading).toBe(true);
    });
  });

  describe('logout', () => {
    it('should clear session and redirect to signin', async () => {
      // Setup authenticated state
      mockAuthStore.user = { id: 'user-123', name: 'Test', email: 'test@example.com' };
      mockAuthStore.isAuthenticated = true;
      mockPost.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useAuth());

      await act(async () => {
        await result.current.actions.logout();
      });

      // Primary: observable state transition
      expect(mockAuthStore.endSession).toHaveBeenCalled();
      expect(mockAuthStore.user).toBeNull();
      expect(mockAuthStore.isAuthenticated).toBe(false);
      // Primary: observable navigation
      expect(mockPush).toHaveBeenCalledWith('/auth/signin');
    });

    it('on Desktop, tells the app that the owner is signing out before the server is asked', async () => {
      const order: string[] = [];
      mockPost.mockImplementation(async () => { order.push('logout'); return {}; });
      const auth = { signingOut: vi.fn(async () => { order.push('signing-out'); }), clearAuth: vi.fn(async () => { order.push('clear'); }) };
      Object.defineProperty(window, 'electron', { value: { isDesktop: true, auth }, configurable: true });
      try {
        const { result } = renderHook(() => useAuth());
        await act(async () => {
          await result.current.actions.logout();
        });
      } finally {
        Reflect.deleteProperty(window, 'electron');
      }
      expect(order).toEqual(['signing-out', 'logout', 'clear']);
    });

    it('should forget the open tabs of both interfaces', async () => {
      mockPost.mockResolvedValue({});
      localStorage.setItem('tabs-storage', 'x');
      localStorage.setItem('imago:tabs:d1', 'x');
      const { result } = renderHook(() => useAuth());

      await act(async () => {
        await result.current.actions.logout();
      });

      expect([localStorage.getItem('tabs-storage'), localStorage.getItem('imago:tabs:d1')]).toEqual([null, null]);
    });

    it('given logout API fails, should still clear session and redirect', async () => {
      mockPost.mockRejectedValue(new Error('API error'));
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => { });

      mockAuthStore.user = { id: 'user-123', name: 'Test', email: 'test@example.com' };
      mockAuthStore.isAuthenticated = true;

      const { result } = renderHook(() => useAuth());

      await act(async () => {
        await result.current.actions.logout();
      });

      // Primary: session cleared despite API failure (graceful degradation)
      expect(mockAuthStore.endSession).toHaveBeenCalled();
      expect(mockPush).toHaveBeenCalledWith('/auth/signin');
      consoleError.mockRestore();
    });

    it('clears the native secure-storage session on a native shell', async () => {
      // Regression: an iOS-only branch here left a revoked session in the
      // Android keychain for fetchWithAuth to keep presenting until a 401.
      mockPost.mockResolvedValue({ ok: true });
      isNativeMock = true;

      const { result } = renderHook(() => useAuth());
      await act(async () => {
        await result.current.actions.logout();
      });

      expect(mockClearNativeSession).toHaveBeenCalled();
      isNativeMock = false;
    });

    it('does not reach for a native store in a plain browser tab', async () => {
      mockPost.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useAuth());
      await act(async () => {
        await result.current.actions.logout();
      });

      expect(mockClearNativeSession).not.toHaveBeenCalled();
    });

    it('finishes the logout even if the capability lookup cannot load', async () => {
      // This runs in logout's `finally`, so anything escaping here skips the
      // localStorage clear, the store reset and the redirect — stranding the
      // user in a half-logged-out shell over a chunk that would not load.
      mockPost.mockResolvedValue({ ok: true });
      bridgeState.failsToLoad = true;
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      const { result } = renderHook(() => useAuth());
      await act(async () => {
        await result.current.actions.logout();
      });

      expect(mockLocalStorage.removeItem).toHaveBeenCalledWith('deviceToken');
      expect(mockPush).toHaveBeenCalledWith('/auth/signin');
      bridgeState.failsToLoad = false;
      consoleError.mockRestore();
    });

    it('should clear deviceToken from localStorage', async () => {
      mockPost.mockResolvedValue({ ok: true });

      const { result } = renderHook(() => useAuth());

      await act(async () => {
        await result.current.actions.logout();
      });

      // Observable: localStorage cleared
      expect(mockLocalStorage.removeItem).toHaveBeenCalledWith('deviceToken');
    });

    it('should purge every saved create-organization setup plan, and nothing else', async () => {
      mockPost.mockResolvedValue({ ok: true });
      mockLocalStorage.setItem('pagespace.orgSetup.u_a.org_1', '{"driveIds":["d1"],"invites":[],"selfEmail":"a@x.io","driveNames":{}}');
      mockLocalStorage.setItem('pagespace.orgSetup.u_b.org_2', '{"driveIds":["d2"],"invites":[],"selfEmail":"b@x.io","driveNames":{}}');
      mockLocalStorage.setItem('unrelated', 'kept');

      const { result } = renderHook(() => useAuth());

      await act(async () => {
        await result.current.actions.logout();
      });

      expect(mockLocalStorage.getItem('pagespace.orgSetup.u_a.org_1')).toBeNull();
      expect(mockLocalStorage.getItem('pagespace.orgSetup.u_b.org_2')).toBeNull();
      expect(mockLocalStorage.getItem('unrelated')).toBe('kept');
    });
  });

  describe('refreshAuth', () => {
    it('given refresh succeeds, should trigger session reload', async () => {
      mockRefreshToken.mockResolvedValue(true);

      const { result } = renderHook(() => useAuth());

      await act(async () => {
        await result.current.actions.refreshAuth();
      });

      // Primary: session reload triggered with force=true
      expect(mockLoadSession).toHaveBeenCalledWith(true);
    });

    it('given refresh fails, should end session', async () => {
      mockRefreshToken.mockResolvedValue(false);
      mockPost.mockResolvedValue({ ok: true });

      mockAuthStore.user = { id: 'user-123', name: 'Test', email: 'test@example.com' };
      mockAuthStore.isAuthenticated = true;

      const { result } = renderHook(() => useAuth());

      await act(async () => {
        await result.current.actions.refreshAuth();
      });

      // Primary: observable state transition - session ended
      expect(mockAuthStore.endSession).toHaveBeenCalled();
    });
  });

  describe('checkAuth', () => {
    it('given not loading, should trigger session load', async () => {
      mockAuthStore.isLoading = false;

      const { result } = renderHook(() => useAuth());

      await act(async () => {
        await result.current.actions.checkAuth();
      });

      expect(mockLoadSession).toHaveBeenCalled();
    });

    it('given already loading, should skip redundant auth check', async () => {
      mockAuthStore.isLoading = true;
      mockLoadSession.mockClear();

      const { result } = renderHook(() => useAuth());

      await act(async () => {
        await result.current.actions.checkAuth();
      });

      // Observable: no redundant load when already loading
      expect(mockLoadSession).not.toHaveBeenCalled();
    });
  });

  describe('sessionDuration', () => {
    it('should expose session duration from helpers', () => {
      mockGetSessionDuration.mockReturnValue(60000);

      const { result } = renderHook(() => useAuth());

      // Observable: duration exposed
      expect(result.current.sessionDuration).toBe(60000);
    });
  });

  describe('error state (legacy compatibility)', () => {
    it('given not authenticated after hydration, should expose isError', () => {
      mockAuthStore.isAuthenticated = false;
      mockAuthStore.isLoading = false;
      mockAuthStore.hasHydrated = true;

      const { result } = renderHook(() => useAuth());

      // Observable: error state for unauthenticated users
      expect(result.current.isError).toBeInstanceOf(Error);
    });

    it('given authenticated, should not expose isError', () => {
      mockAuthStore.isAuthenticated = true;
      mockAuthStore.user = { id: 'user-123', name: 'Test', email: 'test@example.com' };

      const { result } = renderHook(() => useAuth());

      expect(result.current.isError).toBeUndefined();
    });

    it('should expose mutate as alias for checkAuth', () => {
      const { result } = renderHook(() => useAuth());

      expect(result.current.mutate).toBeDefined();
      expect(typeof result.current.mutate).toBe('function');
    });
  });

  describe('token refresh lifecycle', () => {
    // REVIEW: Token refresh timing depends on effect execution order and
    // may vary based on React version and strict mode. These tests verify
    // the refresh is scheduled when appropriate, not exact timing.
    it('given authenticated and hydrated, should schedule token refresh', async () => {
      mockAuthStore.isAuthenticated = true;
      mockAuthStore.user = { id: 'user-123', name: 'Test', email: 'test@example.com' };
      mockAuthStore.hasHydrated = true;

      renderHook(() => useAuth());

      await waitFor(() => {
        expect(mockStartTokenRefresh).toHaveBeenCalled();
      });
    });

    it('given unauthenticated, should not schedule token refresh', async () => {
      vi.useFakeTimers();
      mockAuthStore.isAuthenticated = false;
      mockAuthStore.user = null;
      mockAuthStore.hasHydrated = true;

      renderHook(() => useAuth());

      // Flush queued timers/effects deterministically
      await vi.runOnlyPendingTimersAsync();

      // Observable: no refresh scheduled for unauthenticated users
      expect(mockStartTokenRefresh).not.toHaveBeenCalled();
      vi.useRealTimers();
    });
  });

  describe('initialization', () => {
    it('should initialize event listeners on mount', () => {
      renderHook(() => useAuth());

      expect(mockInitializeEventListeners).toHaveBeenCalled();
    });

    it('given not hydrated, should mark as hydrated on mount', () => {
      mockAuthStore.hasHydrated = false;

      renderHook(() => useAuth());

      // Observable: hydration state updated
      expect(mockAuthStore.setHydrated).toHaveBeenCalledWith(true);
    });

    it('given no session load needed and no in-flight auth, should clear loading', () => {
      mockShouldLoadSession.mockReturnValue(false);
      mockAuthStore._authPromise = null;

      renderHook(() => useAuth());

      expect(mockAuthStore.setLoading).toHaveBeenCalledWith(false);
    });

    it('given shared auth promise in flight, should not clear loading', () => {
      mockShouldLoadSession.mockReturnValue(false);
      mockAuthStore._authPromise = Promise.resolve();

      renderHook(() => useAuth());

      expect(mockAuthStore.setLoading).not.toHaveBeenCalledWith(false);
    });
  });
});
