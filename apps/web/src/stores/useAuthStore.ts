'use client';

import { create } from 'zustand';
import { noticePerson, rememberPerson, runSessionEnd, sessionGuard } from '@/lib/auth/session-end';
import { persist, createJSONStorage } from 'zustand/middleware';
import { navigateInApp } from '@/lib/navigation/app-navigator';
import { signinRouteFromHere } from '@/lib/auth/resolve-signin-next';
import type { SubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';

interface User {
  id: string;
  name: string | null;
  email: string | null;
  image?: string | null;
  emailVerified?: Date | null;
  role?: 'user' | 'admin';
  subscriptionTier?: SubscriptionTier;
  /** ADR 0008 — `/api/auth/me` always sends it; optional for persisted pre-agent state. */
  accountType?: 'human' | 'agent';
  /** Present only for an agent account. */
  agent?: { ownerUserId: string | null; claimedAt: string | null; source: string | null };
}

interface AuthState {
  // Auth state
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  lastAuthCheck: number | null;
  hasHydrated: boolean;

  // Token refresh state
  isRefreshing: boolean;
  refreshTimeoutId: NodeJS.Timeout | null;

  // CSRF protection state
  csrfToken: string | null;

  // Session state
  sessionStartTime: number | null;
  lastActivity: number | null;
  lastActivityUpdate: number | null; // Track when we last updated activity

  // Failed auth attempt tracking
  failedAuthAttempts: number;
  lastFailedAuthCheck: number | null;

  // Permanent auth failure flag (survives page reload to break rehydration loops)
  // This is set when auth definitively fails (e.g., device token revoked)
  // and prevents Zustand rehydration from restoring stale isAuthenticated: true
  authFailedPermanently: boolean;

  // Auth attempt timestamps for loop detection
  // If 5+ attempts occur within 10 seconds, we've detected a loop
  authAttemptTimestamps: number[];

  // Deduplication state
  _authPromise: Promise<void> | null; // Track in-flight auth requests
  _serverSessionInitialized: boolean; // Track if server session was loaded

  // Actions
  setUser: (user: User | null) => void;
  setLoading: (loading: boolean) => void;
  setRefreshing: (refreshing: boolean) => void;
  setRefreshTimeout: (timeoutId: NodeJS.Timeout | null) => void;
  setCsrfToken: (token: string | null) => void;
  setHydrated: (hydrated: boolean) => void;
  setAuthFailedPermanently: (failed: boolean) => void;
  updateActivity: () => void;
  startSession: () => void;
  endSession: () => void;
  recordFailedAuth: () => void;
  clearFailedAttempts: () => void;
  reset: () => void;
  loadSession: (force?: boolean) => Promise<void>;
  initializeFromServer: (initialUser: User | null) => void;
}

const AUTH_CHECK_INTERVAL = 15 * 60 * 1000; // 15 minutes (token refresh handles validation every 12 min)
const ACTIVITY_UPDATE_THROTTLE = 5 * 1000; // Only update activity every 5 seconds
const MAX_FAILED_AUTH_ATTEMPTS = 5; // Max failed attempts before circuit breaker (increased for network resilience)
const MAX_FAILED_AUTH_ATTEMPTS_DESKTOP = 10; // Desktop gets more attempts (transient network issues after wake)
const FAILED_AUTH_TIMEOUT = 60 * 1000; // 60 seconds timeout for failed attempts (increased from 30s)
const AUTH_LOOP_WINDOW_MS = 10 * 1000; // 10 second window for loop detection
const AUTH_LOOP_THRESHOLD = 5; // 5+ attempts in window = loop detected

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      // Initial state
      user: null,
      isLoading: true,
      isAuthenticated: false,
      lastAuthCheck: null,
      hasHydrated: false,
      isRefreshing: false,
      refreshTimeoutId: null,
      csrfToken: null,
      sessionStartTime: null,
      lastActivity: null,
      lastActivityUpdate: null,
      failedAuthAttempts: 0,
      lastFailedAuthCheck: null,
      authFailedPermanently: false,
      authAttemptTimestamps: [],
      _authPromise: null,
      _serverSessionInitialized: false,

      // Actions
      setUser: (user) => {
        if (user) noticePerson(user.id, get().user?.id ?? null);
        set((state) => ({
          user,
          isAuthenticated: !!user,
          lastAuthCheck: Date.now(),
          // Start session if user is set and session not already started
          sessionStartTime: user && !state.sessionStartTime ? Date.now() : state.sessionStartTime,
          lastActivity: user ? Date.now() : state.lastActivity,
          // Clear failed attempts and permanent failure flag on successful auth
          failedAuthAttempts: user ? 0 : state.failedAuthAttempts,
          lastFailedAuthCheck: user ? null : state.lastFailedAuthCheck,
          authFailedPermanently: user ? false : state.authFailedPermanently,
          authAttemptTimestamps: user ? [] : state.authAttemptTimestamps,
        }));
      },

      setLoading: (isLoading) => set({ isLoading }),

      setRefreshing: (isRefreshing) => set({ isRefreshing }),

      setRefreshTimeout: (refreshTimeoutId) => set({ refreshTimeoutId }),

      setCsrfToken: (csrfToken) => set({ csrfToken }),

      setHydrated: (hasHydrated) => set({ hasHydrated }),

      setAuthFailedPermanently: (authFailedPermanently) => {
        if (authFailedPermanently) {
          console.log('[AUTH_STORE] Setting permanent auth failure flag');
        }
        set({ authFailedPermanently });
      },

      updateActivity: () => {
        const now = Date.now();
        const state = get();
        
        // Only update if user is authenticated and we haven't updated recently
        if (state.isAuthenticated) {
          // Throttle updates to prevent excessive re-renders
          if (!state.lastActivityUpdate || (now - state.lastActivityUpdate) > ACTIVITY_UPDATE_THROTTLE) {
            set({ 
              lastActivity: now,
              lastActivityUpdate: now 
            });
          }
        }
      },

      startSession: () => set({
        sessionStartTime: Date.now(),
        lastActivity: Date.now(),
      }),

      endSession: () => {
        const state = get();

        // Clear any pending refresh timeout
        if (state.refreshTimeoutId) {
          clearTimeout(state.refreshTimeoutId);
        }

        // Clear CSRF token from authFetch
        if (typeof window !== 'undefined') {
          import('@/lib/auth/auth-fetch').then(({ clearCSRFToken }) => {
            clearCSRFToken();
          });
        }

        try {
          set({
            user: null,
            isAuthenticated: false,
            sessionStartTime: null,
            lastActivity: null,
            refreshTimeoutId: null,
            isRefreshing: false,
            csrfToken: null,
            // A session load still under way answers for the session that just ended; the next sign-in needs its own.
            isLoading: false,
            _authPromise: null,
          });
        } catch (error) {
          // Storage can be full or blocked. The state itself is set by then, and the rest of the reset must still run.
          console.error('Failed to store the ended session', error);
          try {
            window.localStorage.removeItem('auth-storage');
          } catch {
            // Blocked storage kept nothing either.
          }
        }
        runSessionEnd(state.user?.id ?? null);
      },

      recordFailedAuth: () => {
        set((state) => ({
          failedAuthAttempts: state.failedAuthAttempts + 1,
          lastFailedAuthCheck: Date.now(),
        }));
      },

      clearFailedAttempts: () => {
        set({
          failedAuthAttempts: 0,
          lastFailedAuthCheck: null,
        });
      },

      reset: () => {
        const state = get();

        // Clear any pending refresh timeout
        if (state.refreshTimeoutId) {
          clearTimeout(state.refreshTimeoutId);
        }

        set({
          user: null,
          isLoading: false,
          isAuthenticated: false,
          lastAuthCheck: null,
          isRefreshing: false,
          refreshTimeoutId: null,
          sessionStartTime: null,
          lastActivity: null,
          lastActivityUpdate: null,
          failedAuthAttempts: 0,
          lastFailedAuthCheck: null,
          authFailedPermanently: false,
          authAttemptTimestamps: [],
          _authPromise: null,
          _serverSessionInitialized: false,
        });
      },

      // Initialize store with server session data (prevents initial auth check spam)
      initializeFromServer: (initialUser) => {
        set({
          user: initialUser,
          isAuthenticated: !!initialUser,
          lastAuthCheck: Date.now(),
          _serverSessionInitialized: true,
          sessionStartTime: initialUser ? Date.now() : null,
          lastActivity: initialUser ? Date.now() : null,
        });
      },

      // Deduplicated session loading with promise caching
      loadSession: async (force = false) => {
        const state = get();

        // Return existing promise if already loading (deduplication)
        if (state._authPromise && !force) {
          return state._authPromise;
        }

        // Mark this app boot as session-initialized after the first loadSession attempt.
        // This prevents every future useAuth mount from forcing another immediate load.
        if (!state._serverSessionInitialized) {
          set({ _serverSessionInitialized: true });
        }

        // CRITICAL: Check for permanent auth failure BEFORE attempting any auth
        // This breaks the rehydration loop where Zustand restores stale isAuthenticated: true
        if (state.authFailedPermanently && !force) {
          console.log('[AUTH_STORE] Auth permanently failed - skipping session load (user must login again)');
          set({
            user: null,
            isAuthenticated: false,
            isLoading: false,
          });
          return;
        }

        // Loop detection: Check if we're in a rapid auth attempt loop
        const now = Date.now();
        const recentAttempts = state.authAttemptTimestamps.filter(
          (timestamp) => now - timestamp < AUTH_LOOP_WINDOW_MS
        );
        if (recentAttempts.length >= AUTH_LOOP_THRESHOLD) {
          console.error('[AUTH_STORE] Auth loop detected! 5+ auth attempts in 10 seconds - breaking loop');
          runSessionEnd(get().user?.id ?? null);
          set({
            user: null,
            isAuthenticated: false,
            isLoading: false,
            authFailedPermanently: true, // Prevent further attempts until manual login
            authAttemptTimestamps: [], // Clear timestamps
          });
          return;
        }

        // Track this auth attempt
        set({
          authAttemptTimestamps: [...recentAttempts, now],
        });

        // Skip if circuit breaker is active
        if (!force && authStoreHelpers.shouldSkipAuthCheck()) {
          const isDesktop = typeof window !== 'undefined' && window.electron?.isDesktop;

          if (isDesktop) {
            // Desktop: Don't clear user state on circuit breaker - network may be recovering
            // after sleep/wake. Just skip this check and rely on token refresh to recover.
            console.log('[AUTH_STORE] Circuit breaker active (desktop) - skipping auth check, keeping user state');
            set({ isLoading: false });
            return;
          }

          // Web: Clear user state to force re-login (web has more stable connectivity)
          console.log('[AUTH_STORE] Circuit breaker active - clearing user state');
          rememberPerson(get().user?.id ?? null);
          set({
            user: null,
            isAuthenticated: false,
            isLoading: false,
          });
          return;
        }

        // Create and publish promise before async work starts to avoid races.
        const sameSession = sessionGuard();
        /**
         * A failed refresh can end the session itself (it dispatches auth:expired), and that failure still has
         * to be recorded, but never on a session that has started since.
         */
        const superseded = () => !sameSession() && (get().isAuthenticated || get()._authPromise !== null);
        const authPromise = Promise.resolve().then(async () => {
          try {
            const isDesktop = typeof window !== 'undefined' && window.electron?.isDesktop;
            const headers: Record<string, string> = {};

            // Ask the resolved storage adapter, not the platform: it already
            // encodes whether this platform authenticates with a bearer token.
            // Desktop is handled by its own branch below (it reads through
            // Electron IPC and pre-warms the cache differently), so this covers
            // the native shells only.
            const { getPlatformStorage } = await import('@/lib/auth/platform-storage');
            const storage = getPlatformStorage();
            const usesBearerToken = !isDesktop && storage.usesBearer();

            if (isDesktop && window.electron) {
              const sessionToken = await window.electron.auth.getSessionToken();
              if (!sameSession()) return;

              // If no session token, try to get one via device refresh FIRST
              // This handles app startup when session has expired but device token is valid
              if (!sessionToken) {
                const storedSession = await window.electron.auth.getSession();
                if (!sameSession()) return;
                if (storedSession?.deviceToken) {
                  console.log('[AUTH_STORE] No session token, attempting device refresh');
                  const { refreshAuthSession } = await import('@/lib/auth/auth-fetch');
                  const refreshResult = await refreshAuthSession();
                  if (refreshResult.success ? !sameSession() : superseded()) return;

                  if (!refreshResult.success) {
                    // Device token invalid or refresh failed
                    if (refreshResult.shouldLogout) {
                      console.log('[AUTH_STORE] Device token invalid - user must login');
                      runSessionEnd(get().user?.id ?? null);
                      set({
                        user: null,
                        isAuthenticated: false,
                        isLoading: false,
                        authFailedPermanently: true,
                      });
                    } else {
                      // Transient failure - don't logout, just report not authenticated
                      console.log('[AUTH_STORE] Device refresh failed (transient) - will retry later');
                      rememberPerson(get().user?.id ?? null);
                      set({
                        user: null,
                        isAuthenticated: false,
                        isLoading: false,
                      });
                    }
                    return;
                  }

                  // Refresh succeeded - get the new session token
                  console.log('[AUTH_STORE] Device refresh succeeded, continuing with auth check');
                  const newSessionToken = await window.electron.auth.getSessionToken();
                  if (!sameSession()) return;
                  if (newSessionToken) {
                    headers['Authorization'] = `Bearer ${newSessionToken}`;
                    // Pre-warm auth-fetch cache so subsequent fetchWithAuth calls skip IPC
                    const { warmSessionCache } = await import('@/lib/auth/auth-fetch');
                    warmSessionCache(newSessionToken);
                  }
                } else {
                  // No device token either - not logged in
                  console.log('[AUTH_STORE] No session or device token - user not logged in');
                  runSessionEnd(get().user?.id ?? null);
                  set({
                    user: null,
                    isAuthenticated: false,
                    isLoading: false,
                  });
                  return;
                }
              } else {
                headers['Authorization'] = `Bearer ${sessionToken}`;
                // Pre-warm auth-fetch cache so subsequent fetchWithAuth calls skip IPC
                const { warmSessionCache } = await import('@/lib/auth/auth-fetch');
                warmSessionCache(sessionToken);
              }
            } else if (usesBearerToken) {
              // Native shells: get the session token from the secure store.
              let sessionToken: string | null = null;
              try {
                sessionToken = await storage.getSessionToken();
              } catch (error) {
                // A store fault is not proof the user is signed out — the
                // adapters throw rather than answer `null` precisely so this
                // cannot be mistaken for one. Fall through to the cookie check
                // below, which asks the server instead of guessing.
                console.error('[AUTH_STORE] Secure-store read failed during session load', error);
              }
              if (!sameSession()) return;

              if (sessionToken) {
                headers['Authorization'] = `Bearer ${sessionToken}`;
                // Pre-warm auth-fetch cache so subsequent fetchWithAuth calls skip the store
                const { warmSessionCache } = await import('@/lib/auth/auth-fetch');
                warmSessionCache(sessionToken);
              } else {
                // No bearer token is NOT the same as "not signed in". Every
                // Android session today is a cookie session left by the
                // in-WebView web flow, and `AndroidStorage.getSessionToken()`
                // returns null for exactly that case. Declaring the user logged
                // out here would sign every Android user out on cold launch; the
                // `/api/auth/me` call below settles it with the cookies the
                // WebView already holds, and its existing 401 branch handles a
                // genuinely absent session.
                console.log(`[AUTH_STORE] ${storage.platform}: No session token in secure store - falling back to cookie session check`);
              }
            }

            const response = await fetch('/api/auth/me', {
              credentials: 'include',
              headers,
            });
            if (!sameSession()) return;

            if (response.ok) {
              const userData = await response.json();

              if (!sameSession()) return;
              const currentUser = get().user;
              noticePerson(userData.id, currentUser?.id ?? null);

              // Check if user data actually changed (prevent unnecessary re-renders)
              const hasChanged = !currentUser ||
                currentUser.id !== userData.id ||
                currentUser.name !== userData.name ||
                currentUser.email !== userData.email ||
                currentUser.image !== userData.image ||
                currentUser.emailVerified !== userData.emailVerified ||
                currentUser.subscriptionTier !== userData.subscriptionTier;

              if (hasChanged) {
                // Data changed - update everything
                // Clear failure flags to allow auth after successful OAuth login
                set({
                  user: userData,
                  isAuthenticated: true,
                  lastAuthCheck: Date.now(),
                  failedAuthAttempts: 0,
                  lastFailedAuthCheck: null,
                  authFailedPermanently: false,
                  authAttemptTimestamps: [],
                });
              } else {
                // Data identical - only update timestamp
                // Clear failure flags to allow auth after successful OAuth login
                set({
                  lastAuthCheck: Date.now(),
                  failedAuthAttempts: 0,
                  lastFailedAuthCheck: null,
                  authFailedPermanently: false,
                  authAttemptTimestamps: [],
                });
              }

              // Update activity for new session
              get().updateActivity();
            } else if (response.status === 401) {
              // For desktop: use the unified refresh flow which handles device token properly
              if (isDesktop && window.electron) {
                console.log('[AUTH_STORE] Desktop token validation failed, attempting token refresh');

                // Use the unified refresh flow - it handles device token, rate limiting, etc.
                const { refreshAuthSession, clearSessionCache } = await import('@/lib/auth/auth-fetch');
                const refreshResult = await refreshAuthSession();
                if (refreshResult.success ? !sameSession() : superseded()) return;

                if (refreshResult.success) {
                  console.log('[AUTH_STORE] Token refresh succeeded, retrying session load');
                  clearSessionCache();
                  return get().loadSession(true);
                }

                // Only logout if explicitly told to (device token genuinely invalid)
                if (!refreshResult.shouldLogout) {
                  console.log('[AUTH_STORE] Token refresh failed but not fatal - will retry later');
                  // Record failure but don't clear user - might be transient
                  // Use get() to get current value since state may be stale after async operations
                  set({
                    failedAuthAttempts: get().failedAuthAttempts + 1,
                    lastFailedAuthCheck: Date.now(),
                  });
                  return;
                }

                console.log('[AUTH_STORE] Authentication token invalid, user must re-authenticate');
                runSessionEnd(get().user?.id ?? null);
                // Set permanent failure flag to break rehydration loop
                set({
                  user: null,
                  isAuthenticated: false,
                  failedAuthAttempts: get().failedAuthAttempts + 1,
                  lastFailedAuthCheck: Date.now(),
                  authFailedPermanently: true, // CRITICAL: Prevents loop on page reload
                });
                return;
              }

              if (!force) {
                console.log('[AUTH_STORE] Web token validation failed, attempting token refresh');

                try {
                  const { refreshAuthSession } = await import('@/lib/auth/auth-fetch');
                  const refreshResult = await refreshAuthSession();
                  if (refreshResult.success ? !sameSession() : superseded()) return;

                  if (refreshResult.success) {
                    console.log('[AUTH_STORE] Token refresh succeeded, retrying session load');
                    return get().loadSession(true);
                  }

                  if (!refreshResult.shouldLogout) {
                    // Transient failure - will retry later
                    console.log('[AUTH_STORE] Token refresh failed but not fatal - will retry later');
                    set({
                      failedAuthAttempts: get().failedAuthAttempts + 1,
                      lastFailedAuthCheck: Date.now(),
                    });
                    return;
                  }

                  // Definitive failure - matches desktop behavior (line 434-441)
                  // CRITICAL: authFailedPermanently survives page reload and breaks the loop
                  console.log('[AUTH_STORE] Web auth recovery failed - user must login');
                  runSessionEnd(get().user?.id ?? null);
                  set({
                    user: null,
                    isAuthenticated: false,
                    authFailedPermanently: true, // CRITICAL: persists to localStorage
                    failedAuthAttempts: get().failedAuthAttempts + 1,
                    lastFailedAuthCheck: Date.now(),
                  });
                  return;
                } catch (refreshError) {
                  console.error('[AUTH_STORE] Web token refresh failed:', refreshError);
                  if (superseded()) return;
                  set({
                    failedAuthAttempts: get().failedAuthAttempts + 1,
                    lastFailedAuthCheck: Date.now(),
                  });
                  return;
                }
              }

              // Unauthorized - clear user and record failure
              runSessionEnd(get().user?.id ?? null);
              set({
                user: null,
                isAuthenticated: false,
                failedAuthAttempts: get().failedAuthAttempts + 1,
                lastFailedAuthCheck: Date.now(),
              });
            } else {
              // Other errors - record failure but don't clear user
              set({
                failedAuthAttempts: get().failedAuthAttempts + 1,
                lastFailedAuthCheck: Date.now(),
              });
            }
          } catch (error) {
            console.error('[AUTH_STORE] Session load failed:', error);
            if (!sameSession()) return;
            // Network error - record failure
            set({
              failedAuthAttempts: get().failedAuthAttempts + 1,
              lastFailedAuthCheck: Date.now(),
            });
          } finally {
            // Clear loading state — but ONLY if this call is still the current one.
            // A 401 handler can issue a NESTED loadSession(true) retry (above) from
            // inside this call's own try block; that retry's set({isLoading: true,
            // _authPromise: newPromise}) already ran and is reflected in
            // currentState._authPromise by the time this finally executes (return
            // inside try/finally runs finally synchronously, before this async
            // function's own promise settles — no await separates them). Touching
            // isLoading here unconditionally clobbered that in-flight retry's state,
            // making a stale isAuthenticated look "settled" before the retry's own
            // fetch had even been issued (correctness-review finding, PR #2312).
            set((currentState) => {
              if (currentState._authPromise !== authPromise) {
                return {};
              }

              return { isLoading: false, _authPromise: null };
            });
          }
        });

        // Set loading and store promise for deduplication.
        set({ isLoading: true, _authPromise: authPromise });
        return authPromise;
      },
    }),
    {
      name: 'auth-storage',
      storage: createJSONStorage(() => localStorage), // Use localStorage for persistence across tabs
      partialize: (state) => ({
        // Only persist non-sensitive state
        sessionStartTime: state.sessionStartTime,
        lastActivity: state.lastActivity,
        lastAuthCheck: state.lastAuthCheck,
        // Persist auth state to avoid logout on refresh
        isAuthenticated: state.isAuthenticated,
        // Persist permanent failure flag to break rehydration loops
        // When auth definitively fails, this flag survives page reload
        authFailedPermanently: state.authFailedPermanently,
        // Persist basic user info for faster initial load
        user: state.user ? {
          id: state.user.id,
          name: state.user.name,
          image: state.user.image,
          emailVerified: state.user.emailVerified,
        } : null,
      }),
      // Handle rehydration safely - clear stale auth state if permanent failure flag is set
      onRehydrateStorage: () => (state) => {
        if (state?.authFailedPermanently) {
          console.log('[AUTH_STORE] Rehydrated with permanent failure flag - clearing auth state');
          // Clear auth state but keep the failure flag until user successfully logs in
          state.user = null;
          state.isAuthenticated = false;
        }
      },
    }
  )
);

// Helper functions for auth store
export const authStoreHelpers = {
  // Check if auth data is stale and needs refresh
  needsAuthCheck: (): boolean => {
    const state = useAuthStore.getState();
    if (!state.lastAuthCheck) {
      // After this boot has already performed an auth load and determined no active session,
      // avoid re-checking on every component mount.
      if (state._serverSessionInitialized && !state.isAuthenticated) {
        // If the last attempt failed transiently, allow another retry on subsequent mounts.
        if (state.lastFailedAuthCheck && !state.authFailedPermanently) {
          return true;
        }
        return false;
      }
      return true;
    }
    
    return Date.now() - state.lastAuthCheck > AUTH_CHECK_INTERVAL;
  },

  // Get session duration in milliseconds
  getSessionDuration: (): number => {
    const state = useAuthStore.getState();
    if (!state.sessionStartTime) return 0;
    
    return Date.now() - state.sessionStartTime;
  },

  // Update activity timestamp (call on user interactions)
  trackActivity: (): void => {
    useAuthStore.getState().updateActivity();
  },

  // Check if too many failed auth attempts recently (circuit breaker)
  shouldSkipAuthCheck: (): boolean => {
    const state = useAuthStore.getState();

    // No failed attempts - allow auth check
    if (state.failedAuthAttempts === 0 || !state.lastFailedAuthCheck) {
      return false;
    }

    // Check if timeout has passed
    const timeSinceLastFailure = Date.now() - state.lastFailedAuthCheck;
    if (timeSinceLastFailure > FAILED_AUTH_TIMEOUT) {
      // Timeout passed, clear attempts and allow check
      useAuthStore.getState().clearFailedAttempts();
      return false;
    }

    // Use higher threshold for desktop (more resilient to transient network issues)
    const isDesktop = typeof window !== 'undefined' && window.electron?.isDesktop;
    const maxAttempts = isDesktop ? MAX_FAILED_AUTH_ATTEMPTS_DESKTOP : MAX_FAILED_AUTH_ATTEMPTS;

    // Too many recent failures - skip auth check
    return state.failedAuthAttempts >= maxAttempts;
  },

  // Check if auth check is needed (considering server initialization)
  shouldLoadSession: (): boolean => {
    const state = useAuthStore.getState();

    // Skip if circuit breaker is active
    if (authStoreHelpers.shouldSkipAuthCheck()) {
      return false;
    }

    // Skip if already loading
    if (state._authPromise) {
      return false;
    }

    // Always load if not hydrated yet
    if (!state.hasHydrated) {
      return true;
    }

    // If server session was not initialized this app boot, force one revalidation.
    // Persisted auth state (user/isAuthenticated/lastAuthCheck) can be stale.
    if (!state._serverSessionInitialized) {
      return true;
    }

    // Server session initialized on this boot, so normal staleness policy applies.
    return authStoreHelpers.needsAuthCheck();
  },

  // Initialize store from server session (called during app startup)
  initializeFromServer: (initialUser: User | null): void => {
    useAuthStore.getState().initializeFromServer(initialUser);
  },

  // Load session with deduplication (main method for auth checks)
  loadSession: (force = false): Promise<void> => {
    return useAuthStore.getState().loadSession(force);
  },

  // Cleanup functions for event listeners (stored for proper cleanup)
  _authClearedCleanup: null as (() => void) | null,
  _authSuccessCleanup: null as (() => void) | null,
  _authRefreshedHandler: null as (() => void) | null,
  _authExpiredHandler: null as (() => Promise<void>) | null,

  // Initialize auth event listeners (call once at app startup)
  initializeEventListeners: (): void => {
    if (typeof window === 'undefined') return;

    // Handle desktop OAuth success - hydrate the new session
    const handleAuthSuccess = () => {
      console.log('[AUTH_STORE] Desktop OAuth success received');

      // Clear any previous auth failure state - user just completed OAuth
      useAuthStore.setState({ authFailedPermanently: false });

      // Force session reload to hydrate the new tokens from keychain
      useAuthStore.getState().loadSession(true);
    };

    const handleAuthRefreshed = () => {
      // Import editing store dynamically to avoid circular dependencies
      import('@/stores/useEditingStore').then(({ useEditingStore, getEditingDebugInfo }) => {
        const editingState = useEditingStore.getState();

        // Check if document/form editing is active (AI streaming no longer defers auth logging)
        if (editingState.isAnyEditing()) {
          const debugInfo = getEditingDebugInfo();
          console.log('[AUTH_STORE] Token refreshed during active editing', {
            sessionCount: debugInfo.sessionCount,
            isEditing: debugInfo.isAnyEditing,
            isStreaming: debugInfo.isAnyStreaming,
            sessions: debugInfo.sessions.map(s => ({
              type: s.type,
              id: s.id,
              duration: `${Math.round(s.duration / 1000)}s`,
            })),
          });

          // Store was already updated by use-token-refresh hook
          // No need to reload session - editing protection is working
          return;
        }

        console.log('[AUTH_STORE] Token refreshed successfully');

        // Store was already updated directly by use-token-refresh hook
        // SWR will revalidate endpoints naturally based on their individual configurations:
        // - Per-hook refresh intervals (15s-5min)
        // - On window focus (where enabled)
        // - On reconnect (default SWR behavior)
        // - Manual mutations after operations
        // - Socket.IO real-time updates for messages/usage
        //
        // Removed aggressive "revalidate all /api/*" logic that caused infinite loop:
        // - 80+ simultaneous requests exceeded browser connection limits
        // - ERR_INSUFFICIENT_RESOURCES → 401 errors → more refreshes → infinite loop
        // - Production apps (Notion, Google Docs) don't revalidate all endpoints after token refresh
      });
    };

    const handleAuthExpired = async () => {
      console.log('[AUTH_STORE] Token expired - logging out');

      if (typeof window !== 'undefined' && window.electron?.isDesktop) {
        try {
          // 'expired', not a sign-out: computers paired to Desktop stay connected on their own machine keys.
          await window.electron.auth.clearAuth('expired');
        } catch (error) {
          console.error('[AUTH_STORE] Failed to clear desktop auth session on expiry', error);
        }

        try {
          const { clearSessionCache } = await import('@/lib/auth/auth-fetch');
          clearSessionCache();
        } catch (error) {
          console.error('[AUTH_STORE] Failed to clear session cache on expiry', error);
        }
      }

      // Token expired and couldn't be refreshed, clear session
      const state = useAuthStore.getState();
      state.endSession();

      // Route to the login page, carrying where the user was so signin can put them back:
      // an expiry mid-session never reaches middleware as a page request, so nothing else
      // gets the chance to attach `next=`.
      //
      // Deliberately NOT window.location: a hard navigation to /auth/signin is cancelled
      // and punted to Safari by the iOS shell's navigation policy, blanking the WebView on
      // session expiry (see lib/navigation/app-navigator.ts).
      navigateInApp(signinRouteFromHere());
    };

    const handleAuthCleared = () => {
      console.log('[AUTH_STORE] Desktop auth cleared event received');
      // Clear user state to force signin screen
      const state = useAuthStore.getState();
      state.endSession();
    };

    // Remove existing listeners using stored references to prevent duplicates
    if (authStoreHelpers._authRefreshedHandler) {
      window.removeEventListener('auth:refreshed', authStoreHelpers._authRefreshedHandler);
    }
    if (authStoreHelpers._authExpiredHandler) {
      window.removeEventListener('auth:expired', authStoreHelpers._authExpiredHandler);
    }

    // Store new handler references for future cleanup
    authStoreHelpers._authRefreshedHandler = handleAuthRefreshed;
    authStoreHelpers._authExpiredHandler = handleAuthExpired;

    // Add new listeners
    window.addEventListener('auth:refreshed', handleAuthRefreshed);
    window.addEventListener('auth:expired', handleAuthExpired);

    // Desktop-specific: Listen for IPC auth cleared event
    // CRITICAL: Clean up previous listener to prevent memory leak
    if (typeof window !== 'undefined' && window.electron) {
      // Clean up previous IPC listener if it exists
      if (authStoreHelpers._authClearedCleanup) {
        authStoreHelpers._authClearedCleanup();
        authStoreHelpers._authClearedCleanup = null;
      }

      // Add new listener and store cleanup function
      const cleanup = window.electron.on?.('auth:cleared', handleAuthCleared);
      if (cleanup) {
        authStoreHelpers._authClearedCleanup = cleanup;
      }

      // Desktop-specific: Listen for OAuth success to force session reload
      // This handles the case where desktop OAuth completes but authFailedPermanently
      // was previously set (e.g., from prior auth failures), which would otherwise
      // prevent loadSession() from hydrating the new tokens
      if (authStoreHelpers._authSuccessCleanup) {
        authStoreHelpers._authSuccessCleanup();
        authStoreHelpers._authSuccessCleanup = null;
      }

      const authSuccessCleanup = window.electron.on?.('auth-success', handleAuthSuccess);
      if (authSuccessCleanup) {
        authStoreHelpers._authSuccessCleanup = authSuccessCleanup;
      }
    }
  },
};
