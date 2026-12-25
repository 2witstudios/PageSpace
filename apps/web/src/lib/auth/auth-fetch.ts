'use client';

import { withDeviceTokenLock } from './device-token-lock';
import { createClientLogger } from '@/lib/logging/client-logger';
import { getPlatformStorage, type PlatformStorage, type StoredSession } from './platform-storage';
import { isNativeApp } from '@/lib/capacitor-bridge';
import { readOrgSignInDenial } from './org-sign-in-denial';
import { useOrgReauthStore } from '@/stores/useOrgReauthStore';
import { isSigningOut, signOutsStarted } from './resolve-signin-next';

interface FetchOptions extends RequestInit {
  skipAuth?: boolean;
  maxRetries?: number;
  /** Reports the credentials chosen for the returned attempt, including any retry. */
  onAuthMethod?: (method: 'bearer' | 'cookie') => void;
}

interface QueuedRequest {
  resolve: (value: Response) => void;
  reject: (error: Error) => void;
  url: string;
  options?: FetchOptions;
}

export interface SessionRefreshResult {
  success: boolean;
  shouldLogout: boolean;
}

/** A refresh not made, or whose answer was thrown away, because the person is signing out. */
const NOT_KEPT: SessionRefreshResult = { success: false, shouldLogout: false };

/**
 * Thrown by `fetchJSON`/`post`/etc. on a non-2xx response. A plain `Error`
 * loses the status code the moment it's thrown, which callers need to tell a
 * quota refusal (429) apart from a capability one (403) — `instanceof Error`
 * still holds for every existing catch site.
 */
export class ApiRequestError extends Error {
  readonly status: number;
  /**
   * The parsed JSON error body, when the response had one — `undefined`
   * otherwise (non-JSON body, or a caller that constructed this directly).
   * Some refusals carry more than a message: a claim's 409 names the
   * workspace that already owns the conversation, which is what lets the
   * caller recover instead of degrading. Typed `unknown` on purpose — it is
   * unvalidated wire data, and every reader must narrow it itself.
   */
  readonly body: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.body = body;
  }
}

class AuthFetch {
  private isRefreshing = false;
  private refreshQueue: QueuedRequest[] = [];
  private refreshPromise: Promise<SessionRefreshResult> | null = null;
  private logger = createClientLogger({ namespace: 'auth', component: 'auth-fetch' });
  private csrfToken: string | null = null;
  private csrfTokenPromise: Promise<string | null> | null = null;
  private sessionCache: { token: string } | null = null;
  private sessionFetchPromise: Promise<string | null> | null = null;
  private readonly SESSION_RETRY_DELAY_MS = 100; // 100ms retry delay for async storage
  private authClearedCleanup: (() => void) | null = null;
  private initialized = false;

  // Power state tracking for desktop (prevents refresh during sleep)
  private isSuspended = false;
  private suspendTime: number | null = null;
  private powerEventCleanups: (() => void)[] = [];

  // Refresh cooldown tracking - prevents rapid re-refresh after successful refresh
  // This handles the case where delayed callbacks (e.g., socket's 2-second timeout)
  // try to refresh after the main refresh already completed and rotated the device token
  private lastSuccessfulRefresh: number | null = null;
  private readonly REFRESH_COOLDOWN_MS = 5000; // 5 seconds cooldown after successful refresh

  // Timeout for bearer token retrieval (IPC/Keychain) to prevent hung requests on cold start
  private readonly TOKEN_RETRIEVAL_TIMEOUT_MS = 3000;
  // Bounds the bearer-refresh POST below (refreshBearerSession) — a true network stall (e.g.
  // iOS cold-launch before the network stack is up) must not hang this indefinitely, same
  // hazard the Keychain reads in this class are already guarded against.
  private readonly REFRESH_FETCH_TIMEOUT_MS = 8000;

  // Platform storage abstraction for cross-platform auth
  private storage: PlatformStorage | null = null;

  constructor() {
    this.initializeListeners();
  }

  private getStorage(): PlatformStorage {
    if (!this.storage) {
      this.storage = getPlatformStorage();
    }
    return this.storage;
  }

  private initializeListeners(): void {
    // Prevent duplicate initialization (HMR, multiple imports)
    if (this.initialized) return;
    this.initialized = true;

    // Listen for desktop logout event to clear cache
    if (typeof window !== 'undefined' && window.electron) {
      // Clean up any existing listener first
      if (this.authClearedCleanup) {
        this.authClearedCleanup();
        this.authClearedCleanup = null;
      }

      const cleanup = window.electron.on?.('auth:cleared', () => {
        this.logger.info('Desktop auth cleared event received, clearing session cache');
        this.clearSessionCache();
        this.csrfToken = null;
      });

      if (cleanup) {
        this.authClearedCleanup = cleanup;
      }

      // Initialize power state listeners for desktop
      this.initializePowerListeners();
    }

    // Initialize native-shell lifecycle handling. `@capacitor/app` fires
    // `appStateChange` on every Capacitor platform, and a backgrounded Android
    // app expires its session exactly the way a backgrounded iOS one does — so
    // this asks "is this a native shell?", not "is this iOS?".
    if (isNativeApp()) {
      this.initializeNativeLifecycle();
    }
  }

  /**
   * Initialize power state listeners for desktop app
   * This prevents auth refresh attempts during sleep and forces refresh on wake
   */
  private initializePowerListeners(): void {
    if (typeof window === 'undefined' || !window.electron?.power) return;

    // Clean up any existing listeners
    this.powerEventCleanups.forEach(cleanup => cleanup());
    this.powerEventCleanups = [];

    // Handle system suspend (sleep/hibernate)
    const suspendCleanup = window.electron.power.onSuspend(({ suspendTime }) => {
      this.isSuspended = true;
      this.suspendTime = suspendTime;
      this.logger.info('[Power] System suspended - pausing auth operations', { suspendTime });

      // Dispatch event for other components (like useTokenRefresh) to pause
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('power:suspend', { detail: { suspendTime } }));
      }
    });
    this.powerEventCleanups.push(suspendCleanup);

    // Handle system resume (wake from sleep)
    const resumeCleanup = window.electron.power.onResume(({ resumeTime, sleepDuration, forceRefresh }) => {
      this.isSuspended = false;
      const suspendedAt = this.suspendTime;
      this.suspendTime = null;

      this.logger.info('[Power] System resumed - resuming auth operations', {
        resumeTime,
        sleepDuration,
        sleepDurationMin: Math.round(sleepDuration / 60000),
        forceRefresh,
      });

      // Clear session cache on wake to ensure fresh token retrieval
      this.clearSessionCache();

      // Dispatch event for other components (like useTokenRefresh) to resume
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('power:resume', {
          detail: { resumeTime, sleepDuration, forceRefresh, suspendedAt }
        }));
      }
    });
    this.powerEventCleanups.push(resumeCleanup);

    // Handle screen unlock (user returned)
    const unlockCleanup = window.electron.power.onUnlockScreen(({ shouldRefresh }) => {
      this.logger.debug('[Power] Screen unlocked', { shouldRefresh });

      if (shouldRefresh) {
        // Clear session cache to ensure fresh auth state
        this.clearSessionCache();

        // Dispatch event for soft refresh
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('power:unlock', { detail: { shouldRefresh } }));
        }
      }
    });
    this.powerEventCleanups.push(unlockCleanup);

    this.logger.info('[Power] Power state listeners initialized');
  }

  /**
   * Initialize native app lifecycle handling for session management.
   * Handles background/foreground transitions and proactive session refresh.
   */
  private async initializeNativeLifecycle(): Promise<void> {
    // Dynamic import to avoid bundling Capacitor in web builds
    const capacitorApp = await import('@capacitor/app').catch(() => null);
    if (!capacitorApp) {
      this.logger.warn('[Native] Failed to load @capacitor/app - skipping lifecycle setup');
      return;
    }
    const { App } = capacitorApp;
    let backgroundTime: number | null = null;

    App.addListener('appStateChange', async ({ isActive }: { isActive: boolean }) => {
      if (!isActive) {
        backgroundTime = Date.now();
        this.logger.debug('[Native] App backgrounded', { time: backgroundTime });
      } else {
        const duration = backgroundTime ? Date.now() - backgroundTime : 0;
        backgroundTime = null;
        this.clearSessionCache();
        this.logger.debug('[Native] App foregrounded', { backgroundDurationMs: duration });

        // If backgrounded for more than 5 minutes, proactively refresh session.
        //
        // Deliberately does NOT sign the user out when that refresh reports
        // `shouldLogout`. This is the *proactive* path — no request has been
        // refused — so a refresh that fails for want of a device token proves
        // nothing about the session. `refreshBearerSession` returns
        // `shouldLogout: true` the moment there is no device token to present,
        // and on Android that is the ordinary state of a live cookie session:
        // magic-link sign-in mints a device token only for desktop
        // (`api/auth/magic-link/verify/route.ts`), the OAuth handoff cookie never
        // reaches the WebView, and `useAuth`'s lazy device registration returns
        // early for Capacitor. Acting on it here tore such a user off their page
        // to /auth/signin on every foreground, where recovery immediately bounced
        // them back — a remount and a lost editor buffer, on repeat.
        //
        // Only the server can say a session is over, and the next request asks:
        // a 401 there runs the reactive path, which dispatches `auth:expired`
        // behind its own `isAuthenticated` guard. The cache clear above is what
        // makes that next request use fresh credentials, and it has already run.
        if (duration > 5 * 60 * 1000) {
          this.logger.info('[Native] Long background period detected, refreshing session', {
            durationMin: Math.round(duration / 60000),
          });
          // `allowSignOut: false` is the whole point — see the note above, and
          // the parameter's own doc. Removing the dispatch from THIS function
          // alone achieved nothing: `refreshAuthSession` dispatches internally.
          const result = await this.refreshAuthSession({ allowSignOut: false });
          if (!result.success) {
            this.logger.info('[Native] Proactive refresh did not renew the session; leaving it to the next request', {
              shouldLogout: result.shouldLogout,
            });
          }
        }
      }
    });

    this.logger.info('[Native] Lifecycle listeners initialized');
  }

  /**
   * Check if the system is currently suspended (desktop only)
   */
  isSystemSuspended(): boolean {
    return this.isSuspended;
  }

  /**
   * Get the time when system was suspended (desktop only)
   */
  getSuspendTime(): number | null {
    return this.suspendTime;
  }

  /**
   * Validate that a URL is safe for authenticated requests.
   * Only allows relative URLs and same-origin requests to prevent SSRF.
   */
  private validateRequestUrl(url: string): void {
    // Allow relative URLs (most common case for API calls)
    // Block protocol-relative URLs (//evil.com) which resolve to attacker-controlled hosts
    if (url.startsWith('/') && !url.startsWith('//')) {
      return;
    }

    // For absolute URLs, verify same-origin
    try {
      const parsed = new URL(url, typeof window !== 'undefined' ? window.location.origin : undefined);
      if (typeof window !== 'undefined' && parsed.origin !== window.location.origin) {
        throw new Error(`Cross-origin request blocked: ${parsed.origin}`);
      }
      // Block non-HTTP(S) schemes
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsafe URL scheme: ${parsed.protocol}`);
      }
    } catch (error) {
      if (error instanceof TypeError) {
        throw new Error('Invalid URL');
      }
      throw error;
    }
  }

  async fetch(url: string, options?: FetchOptions): Promise<Response> {
    const { skipAuth = false, maxRetries = 1, onAuthMethod, ...fetchOptions } = options || {};

    // For non-auth requests, just pass through
    if (skipAuth) {
      return fetch(url, fetchOptions);
    }

    // Validate URL to prevent SSRF - only allow same-origin requests
    this.validateRequestUrl(url);

    const storage = this.getStorage();

    // Prepare headers. `baseHeaders` is the caller's own set; credentials are
    // layered over a fresh copy of it on the first attempt and on each retry, so
    // a retry can never inherit a credential the new attempt did not choose.
    const baseHeaders = { ...fetchOptions.headers };
    let credentials = await this.buildAuthCredentials(storage, url, fetchOptions.method, 'initial');
    let headers = { ...baseHeaders, ...credentials.headers };

    // Make the initial request
    // Note: Desktop uses 'include' to receive cookies on login, but sends them as Bearer token
    let response = await fetch(url, {
      ...fetchOptions,
      headers,
      credentials: 'include', // Always include cookies (needed for login and fallback)
    });

    // If we get a 401 and haven't retried yet, try to refresh
    if (response.status === 401 && maxRetries > 0) {
      this.logger.warn('Received 401 response, attempting token refresh before retry', {
        url,
        retriesRemaining: maxRetries,
      });

      // If we're already refreshing, queue this request
      if (this.isRefreshing) {
        this.logger.debug('Token refresh already in progress, queuing request', {
          url,
          queuedRequests: this.refreshQueue.length + 1,
        });
        return this.queueRequest(url, { ...options, maxRetries: maxRetries - 1 });
      }

      // Start the refresh process
      const refreshSuccess = await this.refreshToken();

      if (refreshSuccess) {
        this.logger.info('Token refresh successful, retrying original request', { url });

        credentials = await this.buildAuthCredentials(storage, url, fetchOptions.method, 'refresh');
        headers = { ...baseHeaders, ...credentials.headers };

        // Retry the original request with fresh credentials
        response = await fetch(url, {
          ...fetchOptions,
          headers,
          credentials: 'include',
        });
      } else {
        this.logger.error('Token refresh failed, returning 401 response', { url });
      }
    }

    // Handle CSRF token errors (403) - refresh CSRF token and retry once.
    // Gated on whether THIS request was actually sent with cookie credentials,
    // not on what the platform prefers: a bearer request is exempt from CSRF
    // server-side (`lib/auth/index.ts` `hasBearerAuth`), so retrying one with a
    // fresh token could only repeat the same failure.
    const needsCSRF = credentials.viaCookie && this.requiresCSRFToken(url, fetchOptions.method);
    if (response.status === 403 && needsCSRF && maxRetries > 0) {
      const errorBody = await response.clone().json().catch(() => ({}));

      if (errorBody.code === 'CSRF_TOKEN_INVALID' || errorBody.code === 'CSRF_TOKEN_MISSING') {
        this.logger.warn('CSRF token invalid, refreshing and retrying', { url });

        // Refresh CSRF token
        const newToken = await this.getCSRFToken(true);
        if (newToken) {
          headers = {
            ...headers,
            'X-CSRF-Token': newToken,
          };

          // Retry with new CSRF token
          response = await fetch(url, {
            ...fetchOptions,
            headers,
            credentials: 'include',
          });
        }
      }
    }

    await this.reportOrgSignInDenial(response);
    onAuthMethod?.(credentials.viaCookie ? 'cookie' : 'bearer');
    return response;
  }

  /**
   * D-OW-45: an org's sign-in policy refused this credential. Every request goes through here (SWR reads and
   * mutations alike), so this is the one place that hands the denial to the re-authentication prompt. The caller
   * still receives the response unchanged and handles it as it always did.
   */
  private async reportOrgSignInDenial(response: Response): Promise<void> {
    if (response.status !== 401 && response.status !== 403) return;
    const body: unknown = await response.clone().json().catch(() => null);
    const denial = readOrgSignInDenial(response.status, body);
    if (denial) useOrgReauthStore.getState().report(denial);
  }

  /**
   * The bearer token to present, or `null` when this platform has none right now.
   *
   * The two stages read differently on purpose. On the initial attempt,
   * `getSessionTokenWithTimeout` supplies the session cache and the 3s guard
   * against a Keychain or IPC read that hangs on cold start. On the retry after a
   * refresh, the cache has just been cleared by `refreshToken()` and the token is
   * read straight through — the same call the pre-refactor post-refresh branch
   * made, kept identical so a refreshed desktop or iOS session picks up its new
   * token exactly as it did before.
   */
  private async readBearerToken(
    storage: PlatformStorage,
    url: string,
    stage: 'initial' | 'refresh',
  ): Promise<string | null> {
    if (stage === 'initial') {
      return this.getSessionTokenWithTimeout(storage, url);
    }
    return storage.platform === 'desktop'
      ? this.getSessionFromElectron()
      : storage.getSessionToken();
  }

  /**
   * The credentials this request should carry, and how it is authenticating.
   *
   * A platform's `usesBearer()` is a *preference*, not a guarantee that a bearer
   * token exists. Android reports it while every session is still a cookie one
   * created by the in-WebView web flow, and a desktop/iOS cold start can reach
   * here before the secure store answers. Deciding CSRF from the preference sent
   * those requests with neither a bearer token nor `X-CSRF-Token`, and the server
   * enforces CSRF exactly when a session request carries no bearer
   * (`lib/auth/index.ts`, `requireCSRF && isSessionAuth && !hasBearerAuth`) —
   * so every mutation answered 403 `CSRF_TOKEN_MISSING`.
   *
   * So the rule here mirrors the server's: attach a bearer token if one can be
   * had, and otherwise send exactly what a cookie-authenticated request needs —
   * the device token and, for mutations, a CSRF token. `getCSRFToken()` is
   * cached behind an in-flight promise, so the fallback costs one fetch per
   * session, and it stops costing anything at all on a platform the moment
   * native sign-in gives it a bearer token.
   *
   * `viaCookie` reports which of the two it did, so the 403 CSRF retry can key
   * off what this request actually sent rather than what the platform prefers.
   */
  private async buildAuthCredentials(
    storage: PlatformStorage,
    url: string,
    method: string | undefined,
    stage: 'initial' | 'refresh',
  ): Promise<{ headers: Record<string, string>; viaCookie: boolean }> {
    if (storage.usesBearer()) {
      try {
        const sessionToken = await this.readBearerToken(storage, url, stage);

        if (sessionToken) {
          this.logger.debug(`${storage.platform}: Using Bearer token authentication`, { url, stage });
          return { headers: { 'Authorization': `Bearer ${sessionToken}` }, viaCookie: false };
        }

        this.logger.warn(`${storage.platform}: No session token available for Bearer token`, { url, stage });
      } catch (error) {
        this.logger.error(`${storage.platform}: Failed to get session token for Bearer token`, {
          url,
          stage,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Cookie-based authentication with CSRF protection. Reached by web always,
    // and by a bearer platform whenever it has no bearer token to present.
    const headers: Record<string, string> = {};

    // Include device token for device tracking and "Revoke All Others"
    // functionality. A store fault is logged and dropped rather than thrown:
    // `AndroidStorage.getStoredSession` rejects on a broken keystore, and a
    // request that can still authenticate by cookie must not be turned into an
    // exception because the device *marker* was unreadable.
    //
    // On a bearer platform that reached here, this is the second store read of
    // the request: the token attempt above already read the session, and
    // `getSessionTokenWithTimeout` caches only a non-null token, so nothing
    // memoizes the miss. Deliberately not optimized — the two reads share no
    // path on desktop (its token comes from a different IPC call than its
    // session, behind the session cache and the concurrent-IPC dedup), so
    // collapsing them means restructuring the one branch this change most needs
    // to leave alone. It costs one extra bridge round-trip per request, only in
    // the transitional state where a native platform has no bearer token, and it
    // disappears the moment native sign-in lands: the bearer branch then returns
    // before this code, from a cache, on every request after the first.
    //
    // Bounded, like every other native-store read in this class. Before this
    // change the line was reachable only by `WebStorage`, where it is a
    // synchronous localStorage read; it is now reachable by iOS, Android and
    // desktop whenever no bearer token is available, and a Capacitor or Electron
    // bridge call can hang rather than reject. Unbounded, a hung Keychain on iOS
    // cold launch would leave every `fetchWithAuth` promise pending forever —
    // with no 401 and so no recovery path — after the bearer read had already
    // timed out on that same bridge.
    try {
      const { session } = await this.getStoredSessionWithTimeout(storage);
      if (session?.deviceToken) {
        headers['X-Device-Token'] = session.deviceToken;
        this.logger.debug(`${storage.platform}: Using device token for authentication`, { url });
      }
    } catch (error) {
      this.logger.warn(`${storage.platform}: Failed to read stored session for device token`, {
        url,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (this.requiresCSRFToken(url, method)) {
      const token = await this.getCSRFToken(stage === 'refresh');
      if (token) {
        headers['X-CSRF-Token'] = token;
      }
    }

    return { headers, viaCookie: true };
  }

  private async queueRequest(url: string, options?: FetchOptions): Promise<Response> {
    return new Promise((resolve, reject) => {
      this.refreshQueue.push({ resolve, reject, url, options });
    });
  }

  private async refreshToken(): Promise<boolean> {
    // Nothing is renewed for someone signing out.
    if (isSigningOut()) return false;

    // Atomic check-and-set to prevent race condition where multiple threads
    // check null simultaneously before either sets the promise
    if (this.refreshPromise) {
      this.logger.debug('Refresh already in progress, joining queue');
      const result = await this.refreshPromise;
      return result.success;
    }

    // CRITICAL FIX: Clear session cache IMMEDIATELY before refresh starts
    // This prevents the race condition where:
    // 1. doRefresh() completes and stores new session
    // 2. Original request retries with getSessionFromElectron()
    // 3. Cache still contains OLD session token
    // 4. Retry uses stale token → 401 → infinite loop
    // By clearing cache here, retry will read fresh session from storage
    this.clearSessionCache();
    this.logger.debug('Session cache cleared BEFORE token refresh to prevent stale retry');

    // Set flags and promise IMMEDIATELY (atomic operation)
    this.isRefreshing = true;
    this.refreshPromise = this.doRefresh();

    try {
      const { success, shouldLogout } = await this.refreshPromise;

      // Process queued requests
      const queue = [...this.refreshQueue];
      this.refreshQueue = [];

      if (success) {
        // Track successful refresh for cooldown (prevents delayed callbacks from re-refreshing)
        this.lastSuccessfulRefresh = Date.now();

        // Defensive: Clear session cache again for queued requests
        // (Already cleared before doRefresh, but clear again in case queue accumulated during refresh)
        this.clearSessionCache();
        this.logger.debug('Session cache cleared after successful token refresh (for queued requests)');

        // Retry all queued requests using this.fetch to preserve auth logic
        this.logger.info('Token refresh successful, retrying queued requests', {
          queuedRequests: queue.length,
        });

        queue.forEach(async ({ resolve, reject, url, options }) => {
          try {
            this.logger.debug('Retrying queued request after token refresh', { url });
            // Use this.fetch instead of plain fetch to preserve:
            // - CSRF token injection
            // - Proper headers
            // - Retry logic
            const response = await this.fetch(url, options);
            this.logger.debug('Queued request retry successful', {
              url,
              status: response.status,
            });
            resolve(response);
          } catch (error) {
            this.logger.error('Queued request retry failed', {
              url,
              error: error instanceof Error ? error.message : String(error),
            });
            reject(error as Error);
          }
        });
      } else {
        // Reject all queued requests
        this.logger.warn('Token refresh failed, rejecting queued requests', {
          queuedRequests: queue.length,
        });
        queue.forEach(({ reject }) => {
          reject(new Error('Authentication failed'));
        });
      }

      if (shouldLogout && typeof window !== 'undefined') {
        // Only dispatch auth:expired if user WAS authenticated (prevents loop for new users)
        const { useAuthStore } = await import('@/stores/useAuthStore');
        if (useAuthStore.getState().isAuthenticated) {
          window.dispatchEvent(new CustomEvent('auth:expired'));
        }
      }

      return success;
    } finally {
      this.isRefreshing = false;
      this.refreshPromise = null;
    }
  }

  /**
   * Extract the machine-readable `reason` the device-refresh route attaches to a
   * 401 body (e.g. `invalid_device_token`, `device_id_mismatch`, `rotation_failed`).
   * Returns undefined if the body is missing/not JSON/has no string reason, so the
   * caller can fall back to a generic label. Uses `clone()` so the caller can still
   * read the body if needed.
   */
  private async readServerLogoutReason(response: Response): Promise<string | undefined> {
    try {
      const body = await response.clone().json();
      return typeof body?.reason === 'string' ? body.reason : undefined;
    } catch {
      return undefined;
    }
  }

  private async doRefresh(): Promise<SessionRefreshResult> {
    const signOutsBefore = signOutsStarted();
    const wasLeft = () => signOutsStarted() !== signOutsBefore;
    const storage = this.getStorage();

    const refresh = () => {
      if (storage.usesBearer()) {
        // Desktop uses its own specialized refresh logic with power state handling
        if (storage.platform === 'desktop') {
          return this.refreshDesktopSession(wasLeft);
        }
        // iOS/Android use unified bearer refresh
        return this.refreshBearerSession(wasLeft);
      }

      // Web: Session-based auth with sliding window expiry
      return this.refreshWebSession(wasLeft);
    };
    const result = await refresh();
    // Whatever it found, someone who has signed out needs no second logout.
    return wasLeft() ? NOT_KEPT : result;
  }

  /**
   * Reads the stored session with the same timeout `getSessionTokenWithTimeout` applies to
   * bearer token retrieval — on iOS, Keychain access can hang during app launch, and
   * `getStoredSession()` is the identical underlying bridge call. Without this, a hung read
   * here would strand `refreshBearerSession()` (and anything awaiting it) indefinitely, on
   * the same recovery path this timeout was added to protect elsewhere.
   *
   * Distinguishes a timeout from a resolved-null session: a timeout tells us nothing about
   * whether a device token exists, so the caller must treat it as transient/retryable — never
   * as proof the token is missing (that would force an incorrect logout of a session that may
   * still be perfectly valid).
   */
  private async getStoredSessionWithTimeout(
    storage: PlatformStorage,
  ): Promise<{ session: StoredSession | null; timedOut: boolean }> {
    let timeoutId: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<{ session: null; timedOut: true }>((resolve) => {
      timeoutId = setTimeout(() => {
        this.logger.warn(`${storage.platform}: getStoredSession timed out after ${this.TOKEN_RETRIEVAL_TIMEOUT_MS}ms`);
        resolve({ session: null, timedOut: true });
      }, this.TOKEN_RETRIEVAL_TIMEOUT_MS);
    });

    try {
      return await Promise.race([
        storage.getStoredSession().then((session) => ({ session, timedOut: false as const })),
        timeoutPromise,
      ]);
    } finally {
      clearTimeout(timeoutId!);
    }
  }

  /**
   * Refresh session for Bearer token platforms (iOS, Android)
   *
   * `wasLeft`, here and below: the person signed out since the refresh began, so its answer is not kept.
   */
  private async refreshBearerSession(wasLeft: () => boolean = () => false): Promise<SessionRefreshResult> {
    const storage = this.getStorage();

    try {
      const { session, timedOut } = await this.getStoredSessionWithTimeout(storage);

      if (timedOut) {
        // Transient Keychain hang, not proof the device token is missing — retryable, same
        // as the 429/5xx branch below, so we don't force a logout on a merely-slow read.
        return { success: false, shouldLogout: false };
      }

      // Checked before the device info is read: no device token is a definitive
      // "must re-authenticate", and there is nothing to learn from a bridge call
      // for a session we are about to abandon.
      if (!session?.deviceToken) {
        this.logger.warn(`${storage.platform}: No device token - must re-authenticate`);
        return { success: false, shouldLogout: true };
      }

      const info = await storage.getDeviceInfo();

      // The token and the id it is bound to must come from the SAME read.
      // `/api/auth/device/refresh` enforces strict binding and answers a
      // mismatched pair 401 as a stolen token, after which `clearSession()`
      // below destroys both credentials — so pairing the session's token with
      // whatever `getDeviceInfo()` independently reports is a forced sign-out
      // waiting on a race. Every `PlatformStorage` returns the binding in
      // `session.deviceId`; `info.deviceId` is the fallback for a session that
      // names none (a legacy web-flow session on Android can).
      const deviceId = session.deviceId || info.deviceId;

      if (!deviceId) {
        this.logger.warn(`${storage.platform}: No device id - must re-authenticate`);
        return { success: false, shouldLogout: true };
      }

      const endpoint = storage.platform === 'ios'
        ? '/api/auth/mobile/refresh'
        : '/api/auth/device/refresh';

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.REFRESH_FETCH_TIMEOUT_MS);

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceToken: session.deviceToken,
            deviceId,
            platform: storage.platform,
            userAgent: info.userAgent,
            appVersion: info.appVersion,
          }),
          signal: controller.signal,
        });
        if (wasLeft()) return NOT_KEPT;

        // response.json() below reads the body over the same signal — the controller must stay
        // armed (clearTimeout deferred to the outer finally) through this whole block, not just
        // the fetch() call: a server that flushes headers then stalls mid-body would otherwise
        // hang here with no timeout protection, the exact bug this change exists to prevent.
        if (response.ok) {
          const data = await response.json();
          if (wasLeft()) return NOT_KEPT;
          await storage.storeSession({
            sessionToken: data.sessionToken,
            csrfToken: data.csrfToken || null,
            // Must move with the request body above: persisting a different id
            // than the one just sent would record a session naming an id the
            // token is not bound to — the same divergence, one refresh later.
            deviceId,
            deviceToken: data.deviceToken || session.deviceToken,
          });
          this.clearSessionCache();
          storage.dispatchAuthEvent?.('auth:refreshed');
          this.logger.info(`${storage.platform}: Session refreshed successfully`);
          return { success: true, shouldLogout: false };
        }

        if (response.status === 401) {
          // The device token was refused: the login ended on its own, so Desktop keeps paired computers connected.
          await storage.clearSession('expired');
          this.logger.warn(`${storage.platform}: Device token invalid - logging out`);
          return { success: false, shouldLogout: true };
        }

        if (response.status === 429 || response.status >= 500) {
          this.logger.warn(`${storage.platform}: Refresh returned retryable status`, { status: response.status });
          return { success: false, shouldLogout: false };
        }

        this.logger.error(`${storage.platform}: Refresh failed`, { status: response.status });
        return { success: false, shouldLogout: false };
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          this.logger.warn(`${storage.platform}: Refresh timed out after ${this.REFRESH_FETCH_TIMEOUT_MS}ms`);
          // Transient network stall, not proof the device token is dead — retryable, same as
          // the 429/5xx branch above.
          return { success: false, shouldLogout: false };
        }
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      this.logger.error(`${storage.platform}: Refresh error`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, shouldLogout: false };
    }
  }

  /**
   * Refresh session for web (cookie-based auth with device token recovery)
   */
  private refreshWebSession(wasLeft: () => boolean = () => false): Promise<SessionRefreshResult> {
    return withDeviceTokenLock('refresh', async () => (wasLeft() ? NOT_KEPT : this.recoverWebSession(wasLeft)));
  }

  private async recoverWebSession(wasLeft: () => boolean): Promise<SessionRefreshResult> {
    try {
      const deviceToken = typeof localStorage !== 'undefined'
        ? localStorage.getItem('deviceToken')
        : null;

      if (!deviceToken) {
        this.logger.warn('Web: No device token - session expired, must re-authenticate', {
          logoutReason: 'no_device_token',
        });
        return { success: false, shouldLogout: true };
      }

      this.logger.debug('Web: Attempting session recovery via device token');
      const { getOrCreateDeviceId } = await import('@/lib/analytics/device-fingerprint');
      const deviceId = getOrCreateDeviceId();

      const response = await fetch('/api/auth/device/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceToken,
          deviceId,
          userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
        }),
      });
      if (wasLeft()) return NOT_KEPT;

      if (response.ok) {
        let refreshData: { deviceToken?: string; csrfToken?: string } | null = null;
        try {
          refreshData = await response.json();
        } catch {
          refreshData = null;
        }

        if (wasLeft()) return NOT_KEPT;

        if (refreshData?.deviceToken && typeof localStorage !== 'undefined') {
          try {
            localStorage.setItem('deviceToken', refreshData.deviceToken);
          } catch (storageError) {
            this.logger.warn('Failed to persist refreshed device token', {
              error: storageError instanceof Error ? storageError.message : String(storageError),
            });
          }
        }

        if (refreshData?.csrfToken) {
          this.csrfToken = refreshData.csrfToken;
        } else {
          this.clearCSRFToken();
        }

        this.logger.info('Web: Session recovered via device token');
        if (typeof window !== 'undefined' && window.dispatchEvent) {
          window.dispatchEvent(new CustomEvent('auth:refreshed'));
        }
        return { success: true, shouldLogout: false };
      }

      if (response.status === 401) {
        const logoutReason = await this.readServerLogoutReason(response);
        this.logger.warn('Web: Device token invalid - logging out', {
          logoutReason: logoutReason ?? 'device_refresh_401',
        });
        return { success: false, shouldLogout: true };
      }

      if (response.status === 429 || response.status >= 500) {
        this.logger.warn('Web: Device refresh returned retryable status', { status: response.status });
        return { success: false, shouldLogout: false };
      }

      // Other client errors
      this.logger.error('Web: Device refresh failed', { status: response.status });
      return { success: false, shouldLogout: false };
    } catch (error) {
      this.logger.error('Web: Session refresh error', { error });
      return { success: false, shouldLogout: false };
    }
  }

  private async refreshDesktopSession(wasLeft: () => boolean = () => false): Promise<SessionRefreshResult> {
    if (!window.electron) {
      return { success: false, shouldLogout: false };
    }

    // Don't attempt refresh if system is suspended - it will likely fail
    // and could incorrectly trigger logout
    if (this.isSuspended) {
      this.logger.warn('Desktop: Skipping refresh while system is suspended');
      return { success: false, shouldLogout: false };
    }

    try {
      const first = await this.attemptDesktopDeviceRefresh(wasLeft);
      if (first.kind !== 'unauthorized') {
        return first.result;
      }

      // A single 401 is not proof the session is dead: a concurrent refresh may
      // have just rotated the device token, leaving this attempt with a
      // momentarily-stale token. Retry EXACTLY ONCE with a freshly-read token
      // before logging out. This runs inside the single-flight refreshPromise
      // (:refreshToken/:refreshAuthSession) and the 5s post-success cooldown, so
      // it is one extra attempt — it cannot loop.
      this.logger.warn('Desktop: device refresh returned 401 - retrying once with a fresh token before logout', {
        reason: first.reason,
      });
      this.clearSessionCache();

      if (wasLeft()) return NOT_KEPT;
      const second = await this.attemptDesktopDeviceRefresh(wasLeft);
      if (second.kind === 'unauthorized') {
        // Second consecutive 401 - the device token is genuinely invalid.
        this.logger.warn('Desktop: Device token rejected on retry - user must re-authenticate', {
          logoutReason: second.reason ?? 'device_refresh_401',
        });
        return { success: false, shouldLogout: true };
      }
      return second.result;
    } catch (error) {
      this.logger.error('Desktop: Token refresh request threw an error', {
        error: error instanceof Error ? error : String(error),
      });
      // Don't logout on unexpected errors - let retry logic handle it
      return { success: false, shouldLogout: false };
    }
  }

  /**
   * One desktop device-refresh attempt. Returns `unauthorized` (with the server
   * reason) on a 401 so the caller can decide whether to retry; every other
   * outcome (success, no-token logout, network/429/5xx/unexpected) is terminal
   * and returned as a `result`.
   */
  private async attemptDesktopDeviceRefresh(wasLeft: () => boolean): Promise<
    { kind: 'result'; result: SessionRefreshResult } | { kind: 'unauthorized'; reason?: string }
  > {
    const electron = window.electron;
    if (!electron) {
      return { kind: 'result', result: { success: false, shouldLogout: false } };
    }

    // Freshly read the session each attempt so a retry picks up a token a
    // concurrent refresh may have just stored.
    const session = await electron.auth.getSession();
    const deviceInfo = await electron.auth.getDeviceInfo();

    const deviceToken = session?.deviceToken;

    // Desktop REQUIRES a device token for long-lived sessions
    // If no device token exists, user needs to re-authenticate
    if (!deviceToken) {
      this.logger.warn('Desktop: No device token found - user must re-authenticate', {
        logoutReason: 'no_device_token',
      });
      return { kind: 'result', result: { success: false, shouldLogout: true } };
    }

    let response: Response;

    // Device token refresh (90-day validity)
    // This is the PRIMARY auth mechanism for desktop - designed for long-lived sessions
    try {
      response = await fetch('/api/auth/device/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceToken,
          deviceId: deviceInfo.deviceId,
          userAgent: deviceInfo.userAgent,
          appVersion: deviceInfo.appVersion,
        }),
      });

      if (response.ok) {
        this.logger.debug('Desktop: Device token refresh succeeded');
      }
    } catch (networkError) {
      // Network error - don't logout, let retry logic handle it
      this.logger.warn('Desktop: Device token refresh network error', {
        error: networkError instanceof Error ? networkError.message : String(networkError),
      });
      return { kind: 'result', result: { success: false, shouldLogout: false } };
    }

    if (wasLeft()) return { kind: 'result', result: NOT_KEPT };

    if (response.status === 401) {
      const reason = await this.readServerLogoutReason(response);
      return { kind: 'unauthorized', reason };
    }

    if (response.status === 429) {
      // Rate limited - don't logout, let retry logic handle it
      this.logger.warn('Desktop: Token refresh rate limited');
      return { kind: 'result', result: { success: false, shouldLogout: false } };
    }

    if (response.status >= 500) {
      // Server error - don't logout, let retry logic handle it
      this.logger.warn('Desktop: Token refresh server error', { status: response.status });
      return { kind: 'result', result: { success: false, shouldLogout: false } };
    }

    if (!response.ok) {
      this.logger.error('Desktop: Token refresh failed with unexpected status', {
        status: response.status,
      });
      return { kind: 'result', result: { success: false, shouldLogout: false } };
    }

    const data = await response.json();
    if (wasLeft()) return { kind: 'result', result: NOT_KEPT };

    await electron.auth.storeSession({
      sessionToken: data.sessionToken,
      csrfToken: data.csrfToken,
      // Grace-clobber guard: a rotation-race loser refresh returns NO
      // deviceToken. Persisting `undefined` would wipe the good token and
      // guarantee a 401 → logout on the next cycle. Keep the existing token.
      deviceToken: data.deviceToken ?? deviceToken,
    });

    this.clearSessionCache();
    this.logger.info('Desktop: Session refreshed successfully via secure storage');
    if (typeof window !== 'undefined' && window.dispatchEvent) {
      window.dispatchEvent(new CustomEvent('auth:refreshed'));
    }
    return { kind: 'result', result: { success: true, shouldLogout: false } };
  }

  /**
   * @param options.allowSignOut Whether a `shouldLogout` result may dispatch
   *   `auth:expired` — which tears the user out of the app and back to sign-in.
   *   Defaults true, which is right for every *reactive* caller: they run after a
   *   request has been refused, so the server has already said the session is
   *   over. A **proactive** caller (a timer, an app-foreground handler) must pass
   *   false. Nothing has been refused there, and `refreshBearerSession` reports
   *   `shouldLogout: true` merely for want of a device token — the ordinary state
   *   of a live cookie session on Android.
   */
  async refreshAuthSession(options?: { allowSignOut?: boolean }): Promise<SessionRefreshResult> {
    const { allowSignOut = true } = options ?? {};
    // As in refreshToken.
    if (isSigningOut()) return NOT_KEPT;

    // CRITICAL FIX: Use the same deduplication as refreshToken() to prevent race conditions
    // Previously this called doRefresh() directly, allowing concurrent refreshes when:
    // 1. auth-fetch's internal refreshToken() is triggered by 401
    // 2. useTokenRefresh's scheduled refresh calls refreshAuthSession()
    // Both would call doRefresh() independently, and if device token was rotated by the first,
    // the second would fail with 401 → shouldLogout: true → user logged out!
    if (this.refreshPromise) {
      this.logger.debug('Refresh already in progress via refreshAuthSession, joining existing promise');
      return this.refreshPromise;
    }

    // COOLDOWN CHECK: If we just successfully refreshed, skip this attempt
    // This prevents delayed callbacks (e.g., socket's 2-second timeout) from triggering
    // a redundant refresh after the main refresh already completed and rotated the device token
    if (this.lastSuccessfulRefresh && (Date.now() - this.lastSuccessfulRefresh) < this.REFRESH_COOLDOWN_MS) {
      this.logger.debug('Skipping refresh - within cooldown period after recent successful refresh', {
        timeSinceLastRefresh: Date.now() - this.lastSuccessfulRefresh,
        cooldownMs: this.REFRESH_COOLDOWN_MS,
      });
      return { success: true, shouldLogout: false };
    }

    // Clear session cache before refresh to prevent stale token usage
    this.clearSessionCache();

    // Set the shared promise
    this.isRefreshing = true;
    this.refreshPromise = this.doRefresh();

    try {
      const result = await this.refreshPromise;

      // Process queued requests (mirroring refreshToken() behavior)
      const queue = [...this.refreshQueue];
      this.refreshQueue = [];

      if (result.success) {
        // Track successful refresh for cooldown
        this.lastSuccessfulRefresh = Date.now();

        // Clear session cache for queued requests to get fresh token
        this.clearSessionCache();

        // Retry all queued requests
        this.logger.info('refreshAuthSession: Retrying queued requests', {
          queuedRequests: queue.length,
        });

        queue.forEach(async ({ resolve, reject, url, options }) => {
          try {
            this.logger.debug('Retrying queued request after refreshAuthSession', { url });
            const response = await this.fetch(url, options);
            this.logger.debug('Queued request retry successful', {
              url,
              status: response.status,
            });
            resolve(response);
          } catch (error) {
            this.logger.error('Queued request retry failed', {
              url,
              error: error instanceof Error ? error.message : String(error),
            });
            reject(error as Error);
          }
        });
      } else {
        // Reject all queued requests
        this.logger.warn('refreshAuthSession: Rejecting queued requests', {
          queuedRequests: queue.length,
        });
        queue.forEach(({ reject }) => {
          reject(new Error('Authentication failed'));
        });
      }

      // `allowSignOut` gates this, and the `isAuthenticated` check does not
      // substitute for it: that guard exists to stop a *new* user looping, and a
      // proactive refresh's false positive lands on a user who is very much
      // authenticated.
      if (allowSignOut && result.shouldLogout && typeof window !== 'undefined') {
        // Only dispatch auth:expired if user WAS authenticated (prevents loop for new users)
        const { useAuthStore } = await import('@/stores/useAuthStore');
        if (useAuthStore.getState().isAuthenticated) {
          window.dispatchEvent(new CustomEvent('auth:expired'));
        }
      }

      return result;
    } finally {
      this.isRefreshing = false;
      this.refreshPromise = null;
    }
  }

  /**
   * Gets CSRF token, fetching it from the server if not cached
   * @param refresh - Force refresh the token even if cached
   */
  private async getCSRFToken(refresh = false): Promise<string | null> {
    // Return cached token if available and not forcing refresh
    if (this.csrfToken && !refresh) {
      return this.csrfToken;
    }

    // If a fetch is already in progress, wait for it
    if (this.csrfTokenPromise) {
      return this.csrfTokenPromise;
    }

    // Fetch CSRF token from server
    this.csrfTokenPromise = this.fetchCSRFToken();

    try {
      const token = await this.csrfTokenPromise;
      this.csrfToken = token;
      return token;
    } finally {
      this.csrfTokenPromise = null;
    }
  }

  /**
   * Fetches a new CSRF token from the server
   */
  private async fetchCSRFToken(): Promise<string | null> {
    try {
      const response = await fetch('/api/auth/csrf', {
        credentials: 'include',
      });

      if (!response.ok) {
        this.logger.error('Failed to fetch CSRF token', {
          status: response.status,
        });
        return null;
      }

      const data = await response.json();
      this.logger.debug('CSRF token fetched successfully');
      return data.csrfToken;
    } catch (error) {
      this.logger.error('Error fetching CSRF token', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Gets session token with a timeout to prevent hung requests on cold start.
   * On Desktop, IPC calls to Electron can hang if the main process is busy.
   * On iOS, Keychain access can hang during app launch.
   * If timeout fires, returns null so the request proceeds without auth → 401 → SWR retry handles recovery.
   */
  private async getSessionTokenWithTimeout(storage: PlatformStorage, url: string): Promise<string | null> {
    // Fast path: return cached token for ANY bearer platform (desktop, iOS, Android)
    // Desktop already gets this via getSessionFromElectron(), but iOS/Android skip
    // that method and go straight to storage.getSessionToken() which has no cache.
    if (this.sessionCache) {
      return this.sessionCache.token;
    }

    const tokenPromise = storage.platform === 'desktop'
      ? this.getSessionFromElectron()
      : storage.getSessionToken();

    let timeoutId: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => {
        this.logger.warn(`${storage.platform}: Session token retrieval timed out after ${this.TOKEN_RETRIEVAL_TIMEOUT_MS}ms`, { url });
        resolve(null);
      }, this.TOKEN_RETRIEVAL_TIMEOUT_MS);
    });

    try {
      const token = await Promise.race([tokenPromise, timeoutPromise]);
      // Cache the token after slow-path resolution so subsequent calls are instant
      if (token) {
        this.sessionCache = { token };
      }
      return token;
    } finally {
      clearTimeout(timeoutId!);
    }
  }

  /**
   * Gets session token from Electron with permanent caching.
   * Cache is invalidated explicitly via clearSessionCache() (called on logout,
   * token refresh, suspend/resume, auth:cleared IPC). No TTL - identical to
   * how cookies work on web (present until explicitly removed).
   * Concurrent IPC calls are deduplicated via sessionFetchPromise.
   * @returns Session token string or null if not authenticated
   */
  private async getSessionFromElectron(): Promise<string | null> {
    // Return cached token if available (no TTL - invalidated explicitly)
    if (this.sessionCache) {
      return this.sessionCache.token;
    }

    const electron = window.electron;
    if (!electron) return null;

    // Deduplicate concurrent IPC calls (e.g., multiple SWR hooks firing at once)
    if (this.sessionFetchPromise) {
      return this.sessionFetchPromise;
    }

    this.sessionFetchPromise = (async () => {
      try {
        let token = await electron.auth.getSessionToken();

        // DEFENSIVE FIX: If null, retry once after brief delay
        // This handles async timing issues where storage hasn't completed yet
        if (!token) {
          await new Promise(resolve => setTimeout(resolve, this.SESSION_RETRY_DELAY_MS));
          token = await electron.auth.getSessionToken();

          if (token) {
            this.logger.info(`Session retrieval succeeded on retry after ${this.SESSION_RETRY_DELAY_MS}ms delay`);
          }
        }

        if (token) {
          this.sessionCache = { token };
        } else {
          this.logger.debug('Session token is null after IPC — not caching to allow future re-checks');
        }
        return token;
      } finally {
        this.sessionFetchPromise = null;
      }
    })();

    return this.sessionFetchPromise;
  }

  /**
   * Clears the cached session token.
   * Should be called when user logs out or when token needs to be refreshed.
   */
  clearSessionCache(): void {
    this.sessionCache = null;
  }

  /**
   * Pre-populates the session cache with a known-good token.
   * Call this after loadSession() successfully retrieves a desktop token via IPC
   * to avoid a redundant IPC roundtrip when fetchWithAuth runs shortly after.
   */
  warmSessionCache(token: string): void {
    this.sessionCache = { token };
  }

  /**
   * Checks if a request requires CSRF token
   * CSRF is required for:
   * - Mutation methods (POST, PUT, PATCH, DELETE)
   * - API routes (not auth endpoints like login/signup)
   */
  private requiresCSRFToken(url: string, method: string = 'GET'): boolean {
    const mutationMethods = ['POST', 'PUT', 'PATCH', 'DELETE'];
    if (!mutationMethods.includes(method.toUpperCase())) {
      return false;
    }

    // Exempt certain auth endpoints that establish sessions
    const csrfExemptPaths = [
      // REMOVED: '/api/auth/refresh' - route doesn't exist (dropped in device token migration)
      '/api/auth/google',
      '/api/auth/resend-verification',
      '/api/stripe/webhook',
      '/api/internal/',
    ];

    return !csrfExemptPaths.some((path) => url.includes(path));
  }

  /**
   * Clears the cached CSRF token
   * Useful when logging out or when token needs to be refreshed
   */
  clearCSRFToken(): void {
    this.csrfToken = null;
    this.csrfTokenPromise = null;
  }

  /**
   * Synchronously returns the in-memory CSRF token, if one has already been fetched.
   * For use in contexts that can't await (e.g. a `beforeunload` handler).
   */
  getCachedCSRFToken(): string | null {
    return this.csrfToken;
  }

  // Helper method for JSON requests
  async fetchJSON<T = unknown>(url: string, options?: FetchOptions): Promise<T> {
    const response = await this.fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...options?.headers,
      },
    });

    if (!response.ok) {
      const text = await response.text().catch(() => 'Request failed');
      // Try to parse JSON error response and extract error message
      try {
        const json = JSON.parse(text);
        throw new ApiRequestError(json.error || json.message || text, response.status, json);
      } catch (parseError) {
        // If parsing fails, it's not JSON - use the raw text
        if (parseError instanceof SyntaxError) {
          throw new ApiRequestError(text, response.status);
        }
        // Re-throw if it's our Error from above
        throw parseError;
      }
    }

    if (response.status === 204) return undefined as T;
    return response.json();
  }

  // Helper method for POST requests
  async post<T = unknown>(url: string, body?: unknown, options?: FetchOptions): Promise<T> {
    return this.fetchJSON<T>(url, {
      ...options,
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  // Helper method for PUT requests
  async put<T = unknown>(url: string, body?: unknown, options?: FetchOptions): Promise<T> {
    return this.fetchJSON<T>(url, {
      ...options,
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  // Helper method for DELETE requests
  async delete<T = unknown>(url: string, body?: unknown, options?: FetchOptions): Promise<T> {
    return this.fetchJSON<T>(url, {
      ...options,
      method: 'DELETE',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  // Helper method for PATCH requests
  async patch<T = unknown>(url: string, body?: unknown, options?: FetchOptions): Promise<T> {
    return this.fetchJSON<T>(url, {
      ...options,
      method: 'PATCH',
      body: body ? JSON.stringify(body) : undefined,
    });
  }
}

// Create a true global singleton using Symbol.for to ensure single instance
// across different import paths and bundler contexts (critical for mobile apps)
const AUTHFETCH_KEY = Symbol.for('pagespace.authfetch.singleton');

function getAuthFetch(): AuthFetch {
  const globalObj = globalThis as typeof globalThis & { [key: symbol]: AuthFetch };
  if (!globalObj[AUTHFETCH_KEY]) {
    globalObj[AUTHFETCH_KEY] = new AuthFetch();
    console.log('[AUTH_FETCH] Created global singleton instance');
  }
  return globalObj[AUTHFETCH_KEY];
}

// Export the class for extensibility if needed
export { AuthFetch };

// Export convenience functions using guaranteed singleton
// This ensures all imports reference the same AuthFetch instance
export const fetchWithAuth = (...args: Parameters<AuthFetch['fetch']>) =>
  getAuthFetch().fetch(...args);

export const fetchJSON = <T = unknown>(...args: Parameters<AuthFetch['fetchJSON']>) =>
  getAuthFetch().fetchJSON<T>(...args);

export const post = <T = unknown>(url: string, body?: unknown, options?: FetchOptions) =>
  getAuthFetch().post<T>(url, body, options);

export const put = <T = unknown>(url: string, body?: unknown, options?: FetchOptions) =>
  getAuthFetch().put<T>(url, body, options);

export const del = <T = unknown>(url: string, body?: unknown, options?: FetchOptions) =>
  getAuthFetch().delete<T>(url, body, options);

export const patch = <T = unknown>(url: string, body?: unknown, options?: FetchOptions) =>
  getAuthFetch().patch<T>(url, body, options);

export const clearCSRFToken = () =>
  getAuthFetch().clearCSRFToken();

export const clearSessionCache = () =>
  getAuthFetch().clearSessionCache();

export const warmSessionCache = (token: string) =>
  getAuthFetch().warmSessionCache(token);

export const refreshAuthSession = (options?: { allowSignOut?: boolean }) =>
  getAuthFetch().refreshAuthSession(options);

export const getCachedCSRFToken = () =>
  getAuthFetch().getCachedCSRFToken();
