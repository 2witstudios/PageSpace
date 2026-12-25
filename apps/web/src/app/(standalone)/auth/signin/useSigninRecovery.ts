'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { fetchWithAuth, refreshAuthSession } from '@/lib/auth/auth-fetch';
import { getPlatformStorage } from '@/lib/auth/platform-storage';
import type { PlatformStorage } from '@/lib/auth/platform-storage/types';
import { useAuthStore } from '@/stores/useAuthStore';
import { decideSigninRecovery, type SigninRecoveryInput } from './signin-recovery';
import { landSignedIn } from '@/lib/imago/land-signed-in';

const DEFAULT_NEXT = '/d';
const DESKTOP_NAVIGATION_ATTEMPT_KEY = 'pagespace:desktop-signin-navigation';
const SHELL_NAVIGATION_ATTEMPT_KEY = 'pagespace:shell-signin-navigation';

// Matches AuthFetch's TOKEN_RETRIEVAL_TIMEOUT_MS (auth-fetch.ts) — same underlying Keychain
// round-trip, same "can hang during app launch on iOS" hazard. Exported so the regression test
// can assert against it directly instead of a hardcoded duplicate that could silently drift.
export const DEVICE_TOKEN_TIMEOUT_MS = 3000;

// Bounds checkMeAuthenticated's fetchWithAuth call — long enough to cover a legitimate
// refresh-and-retry cycle happening inside that same call, short enough to bound the loading
// screen against a true network stall (no rejection, no resolution).
export const CHECK_ME_TIMEOUT_MS = 8000;

// Backstop for the whole recovery driver — longer than the worst-case BOUNDED chain, so it
// never fires while a legitimate (merely slow, not hung) recovery is still in flight. On the
// bearer platforms (iOS/Android) this is sequential: readStoredSession, then checkMeAuthenticated,
// then (if needed) refreshBearerSession's own two-stage timeout in AuthFetch (its Keychain
// read, then its refresh POST) — roughly 22s at today's per-step timeouts (DEVICE_TOKEN_TIMEOUT_MS,
// CHECK_ME_TIMEOUT_MS, and AuthFetch's TOKEN_RETRIEVAL_TIMEOUT_MS + REFRESH_FETCH_TIMEOUT_MS,
// summed by hand here since the AuthFetch constants are private and this value can't reference
// them directly — re-check this sum if any of those change). Guards against a hang anywhere in
// the chain we haven't found or bounded yet — notably the web and desktop device-token refresh
// paths, which remain unbounded (deferred follow-up) — without misfiring mid-chain on the
// platform this recovery flow exists for.
export const RECOVERY_FAILSAFE_TIMEOUT_MS = 25000;

/**
 * Read the saved session from platform storage
 * (D1): desktop reads safeStorage over IPC (window.electron.auth) via DesktopStorage, web reads
 * localStorage via WebStorage. The old localStorage-only check saw nothing on desktop, which is
 * why native shells could never self-recover. Async because the desktop read is an IPC round-trip.
 *
 * Raced against a timeout because the underlying native call can hang indefinitely (iOS
 * Keychain access during app launch) — same hazard `getSessionTokenWithTimeout` guards
 * against in auth-fetch.ts. Without this, a hung call leaves `recovering` stuck `true`
 * forever, stranding the user on the loading screen.
 */
async function readStoredSession(storage: PlatformStorage) {
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<null>((resolve) => {
    timeoutId = setTimeout(() => resolve(null), DEVICE_TOKEN_TIMEOUT_MS);
  });

  try {
    return await Promise.race([
      storage.getStoredSession(),
      timeoutPromise,
    ]);
  } catch {
    // Storage unavailable (IPC failure / SSR) — treat as no token and fall through to the form.
    return null;
  } finally {
    clearTimeout(timeoutId!);
  }
}

/**
 * Observe the current session via GET /api/auth/me through `fetchWithAuth` (D1): it attaches the
 * Bearer token on native shells. Desktop handles refresh explicitly so this probe cannot
 * initiate sign-out. Track the successful credential so the mobile shells can distinguish a navigation
 * cookie from a bearer found after the initial storage check.
 */
async function checkMeAuthenticated(isDesktop: boolean): Promise<'cookie' | 'bearer' | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CHECK_ME_TIMEOUT_MS);
  let method: 'cookie' | 'bearer' = 'cookie';

  try {
    const response = await fetchWithAuth('/api/auth/me', {
      credentials: 'include',
      ...(isDesktop && { maxRetries: 0 }),
      signal: controller.signal,
      onAuthMethod: (usedMethod) => { method = usedMethod; },
    });
    return response.ok ? method : null;
  } catch {
    // Network error (including an abort on timeout) — treat as unauthenticated and fall
    // through to the device-token path.
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Imperative shell for silent session recovery on the signin page.
 *
 * Runs the effects — GET /api/auth/me (via fetchWithAuth), reading the device token from
 * platform storage, the AuthFetch refresh, the router navigation — and defers every decision to
 * the pure `decideSigninRecovery` core. See ./signin-recovery.ts for why this exists (the
 * 2026-07-07 middleware change that started bouncing recoverable sessions to the signin form,
 * and the D1 fix that lets native shells recover too).
 *
 * Returns `recovering`: while true, the page shows a minimal loading state instead of the
 * form, so a user who is about to be redirected never sees the form flash. It flips to
 * false only when recovery lands on the form; on a redirect it stays true through the
 * navigation.
 *
 * READINESS. Recovery must not begin until `ready` is true. The signin page resolves the
 * post-recovery destination (`nextPath`) from the browser URL in a mount effect, so on the
 * very first render it is not yet known — for a middleware *rewrite* (the iOS/deep-link
 * flow, see resolve-signin-next.ts) `nextPath` is `undefined` until that effect runs.
 * Starting earlier would capture the unresolved destination and silently redirect a
 * recovered user to `/d` instead of the page they originally opened. Gating on
 * `ready` guarantees the destination is resolved before the one-shot recovery starts.
 *
 * STRICTMODE. The effect keys on `ready` (not a persisted ref), so it is safe under React
 * StrictMode's dev mount probe: the `cancelled` cleanup aborts the discarded first run and
 * the re-run starts fresh, rather than a ref latching `true` and stranding the page on the
 * loading state. Recovery still runs once per real mount because `ready` flips false→true
 * exactly once (`browserPath` is set a single time).
 */
export function useSigninRecovery(
  nextPath: string | undefined,
  ready: boolean,
): { recovering: boolean } {
  const router = useRouter();
  const [recovering, setRecovering] = useState(true);

  useEffect(() => {
    if (!ready) return;

    let cancelled = false;
    const navigationCookieRequest = new AbortController();

    // Keep the deadline armed until sign-in unmounts. A navigation request can finish
    // without leaving this screen, including when middleware rewrites the same URL again.
    const showForm = () => {
      clearTimeout(failsafeTimer);
      if (cancelled) return;
      cancelled = true;
      navigationCookieRequest.abort();
      // The form is shown when there is no session, or none could be confirmed in time. Either way the client
      // is reset now, not at the next sign-in. Open tabs are kept.
      setRecovering(false);
      try {
        useAuthStore.getState().endSession();
      } catch (error) {
        // Storage can be full or blocked. The form must work without the reset.
        console.error('Failed to reset the client on the sign-in page', error);
      }
    };
    const failsafeTimer = setTimeout(showForm, RECOVERY_FAILSAFE_TIMEOUT_MS);

    const run = async () => {
      // Another browser tab may have signed in since this page loaded. Take its state, so that an older one is
      // neither acted on below nor stored over it by the reset. Absent when storage is blocked.
      await useAuthStore.persist?.rehydrate();
      if (cancelled) return;
      const storage = getPlatformStorage();
      const destination = nextPath ?? DEFAULT_NEXT;
      const isDesktop = storage.platform === 'desktop';
      if (isDesktop) {
        const lastAttempt = sessionStorage.getItem(DESKTOP_NAVIGATION_ATTEMPT_KEY);
        if (lastAttempt !== null && Date.now() - Number(lastAttempt) < RECOVERY_FAILSAFE_TIMEOUT_MS) {
          showForm();
          return;
        }
      }
      let navigationAttempt: string | null = null;
      // The attempt as stored: no fragment, which can hold a step-up grant (`#step_up_token=…`).
      let attemptKey = '';
      // Both mobile shells hold a bearer, but a page load carries only the cookie.
      if (storage.platform === 'ios' || storage.platform === 'android') {
        const [attemptTime, attemptedUrl] =
          (sessionStorage.getItem(SHELL_NAVIGATION_ATTEMPT_KEY) ?? '').split(' ', 2);
        navigationAttempt = new URL(destination, window.location.origin).href;
        attemptKey = navigationAttempt.split('#')[0];
        if (
          attemptedUrl === attemptKey
          && Date.now() - Number(attemptTime) < RECOVERY_FAILSAFE_TIMEOUT_MS
        ) {
          showForm();
          return;
        }
      }

      const observed: SigninRecoveryInput = {
        // Read fresh from the store rather than subscribing: this effect runs once and must
        // see the flag's value when recovery starts, not restart when it later changes.
        authFailedPermanently: useAuthStore.getState().authFailedPermanently,
        meAuthenticated: undefined,
        hasDeviceToken: false,
        refreshSucceeded: undefined,
      };
      if (!observed.authFailedPermanently) {
        const stored = await readStoredSession(storage);
        observed.hasDeviceToken = !!stored?.deviceToken;
        // The desktop dashboard requires native auth. A remaining browser
        // cookie alone can only send the window back to this form.
        if (isDesktop && !stored?.sessionToken && !observed.hasDeviceToken) {
          showForm();
          return;
        }
      }
      if (cancelled) return;
      let meUsedBearer = false;

      // Drive the pure machine: perform each action, feed the result back, repeat until
      // a terminal action. The machine never loops back to an earlier step, and every
      // effect below is a strictly-forward observation, so this cannot spin.
      for (;;) {
        if (cancelled) return;
        const action = decideSigninRecovery(observed);

        switch (action.type) {
          case 'show-form':
            showForm();
            return;

          case 'redirect':
            if (navigationAttempt && (meUsedBearer || observed.refreshSucceeded)) {
              // An explicit device refresh already writes the cookie. A 200 from
              // check-me using a bearer does not prove the navigation cookie exists.
              if (!observed.refreshSucceeded) {
                const response = await fetchWithAuth('/api/auth/mobile/navigation-session', {
                  method: 'POST',
                  maxRetries: 0,
                  redirect: 'error',
                  signal: navigationCookieRequest.signal,
                });
                if (cancelled) return;
                if (response.status !== 204) {
                  showForm();
                  return;
                }
              }

              // A fresh document bypasses Next's cached rewrite. If the WebView
              // discarded the cookie and shows sign-in again, stop after this attempt.
              sessionStorage.setItem(SHELL_NAVIGATION_ATTEMPT_KEY, `${Date.now()} ${attemptKey}`);
              if (navigationAttempt === window.location.href) {
                location.reload();
              } else {
                location.replace(destination);
              }
              return;
            }
            if (isDesktop) {
              sessionStorage.setItem(DESKTOP_NAVIGATION_ATTEMPT_KEY, String(Date.now()));
            }
            landSignedIn(destination, { router });
            return;

          case 'check-me': {
            const method = await checkMeAuthenticated(isDesktop);
            observed.meAuthenticated = method !== null;
            meUsedBearer = method === 'bearer';
            break;
          }

          case 'refresh': {
            const result = isDesktop
              ? await refreshAuthSession({ allowSignOut: false })
              : await refreshAuthSession();
            observed.refreshSucceeded = result.success;
            break;
          }
        }
      }
    };

    // Fail open: recovery is best-effort, so an unexpected rejection anywhere in the driver
    // must fall back to showing the form — never strand the page on the loading state (this
    // is the app's primary auth entry point). `refreshAuthSession`/`fetchWithAuth` resolve a
    // result today, but their types make no never-throw guarantee, and neither does a dynamic
    // import inside them.
    void run().catch(showForm);

    return () => {
      cancelled = true;
      clearTimeout(failsafeTimer);
      navigationCookieRequest.abort();
    };
    // Starts once, when `ready` flips true; `nextPath` is fully resolved by then and stable
    // thereafter (browserPath is set a single time), so it is intentionally not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  return { recovering };
}
