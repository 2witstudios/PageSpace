'use client';

import { useEffect, useRef, useCallback } from 'react';
import { isCapacitorApp } from '@/lib/capacitor-bridge';

export interface UseAppStateRecoveryOptions {
  /**
   * Called when the app resumes from background.
   * Use this to refresh messages from the database.
   */
  onResume: () => Promise<void> | void;

  /**
   * Whether to enable recovery.
   *
   * PREFER THE CALLBACK FORM. A boolean is captured at render, and iOS freezes JS
   * the moment the app backgrounds — so the value that ends up gating the resume is
   * whatever was true when the app went away, not what is true when it comes back.
   * That is how the AI-page recovery path came to be dead in exactly the case it
   * was written for. A callback is evaluated at fire time.
   *
   * @default true
   */
  enabled?: boolean | (() => boolean);

  /**
   * Minimum time in background before triggering recovery (ms)
   * This prevents rapid focus changes from triggering unnecessary refreshes.
   * @default 5000 (5 seconds)
   */
  minBackgroundTime?: number;

  /**
   * How long to wait after a return before calling onResume (ms), so a connection that is about
   * to come back can do so first. Leaving again calls the wait off; the next return waits in full
   * and still counts from the first departure.
   * @default 0 (no wait)
   */
  settleTime?: number;

  /**
   * Whether to use debug logging
   * @default false
   */
  debug?: boolean;
}

/**
 * Hook to recover app state after returning from background.
 *
 * When an AI stream is in progress and the user backgrounds the app (or switches tabs),
 * the stream continues server-side but the client may disconnect. This hook detects
 * when the app returns to foreground and triggers a refresh to fetch the completed
 * AI response from the database.
 *
 * Works with both:
 * - Capacitor native apps (App.addListener('appStateChange'))
 * - Web browsers (document.visibilitychange)
 *
 * @example
 * ```tsx
 * useAppStateRecovery({
 *   onResume: async () => {
 *     // Fetch latest messages from database
 *     await mutate(); // SWR refresh
 *   },
 *   // Callback form — evaluated on resume, not captured at render.
 *   enabled: () => !useEditingStore.getState().isAnyEditing(),
 * });
 * ```
 */
export function useAppStateRecovery({
  onResume,
  enabled = true,
  minBackgroundTime = 5000,
  settleTime = 0,
  debug = false,
}: UseAppStateRecoveryOptions): void {
  const backgroundStartRef = useRef<number | null>(null);
  const onResumeRef = useRef(onResume);
  const pendingRefreshRef = useRef(false);
  /** A return that came while a refresh was still running, to be handled once it ends. */
  const returnedMeanwhileRef = useRef(false);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Assigned during render so handleResume reads the latest gate without listing
  // `enabled` as a dependency (which would re-register the listeners on every flip).
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  // Keep callback ref updated
  useEffect(() => {
    onResumeRef.current = onResume;
  }, [onResume]);

  const log = useCallback(
    (message: string, ...args: unknown[]) => {
      if (debug) {
        console.log(`[useAppStateRecovery] ${message}`, ...args);
      }
    },
    [debug]
  );

  const handleResumeRef = useRef<() => Promise<void>>(async () => {});

  const refresh = useCallback(async () => {
    log('Triggering recovery refresh');
    pendingRefreshRef.current = true;
    // Taken before the refresh, so a departure during it is not cleared with it.
    backgroundStartRef.current = null;

    try {
      await onResumeRef.current();
      log('Recovery refresh complete');
    } catch (error) {
      console.error('[useAppStateRecovery] Refresh failed:', error);
    } finally {
      pendingRefreshRef.current = false;
      if (returnedMeanwhileRef.current) {
        returnedMeanwhileRef.current = false;
        void handleResumeRef.current();
      }
    }
  }, [log]);

  const handleResume = useCallback(async () => {
    // Evaluated HERE, on resume — not captured at render. See `enabled` above.
    const gate = enabledRef.current;
    const isEnabled = typeof gate === 'function' ? gate() : gate;
    if (!isEnabled) {
      log('Resume ignored - hook disabled');
      return;
    }

    const backgroundDuration = backgroundStartRef.current
      ? Date.now() - backgroundStartRef.current
      : 0;

    if (backgroundDuration < minBackgroundTime) {
      log('Resume ignored - insufficient background time', {
        duration: backgroundDuration,
        required: minBackgroundTime,
      });
      return;
    }

    // Prevent duplicate refresh calls
    if (pendingRefreshRef.current) {
      log('Resume deferred - refresh already pending');
      returnedMeanwhileRef.current = true;
      return;
    }
    if (settleTimerRef.current !== null) {
      log('Resume ignored - already settling');
      return;
    }

    if (settleTime > 0) {
      settleTimerRef.current = setTimeout(() => {
        settleTimerRef.current = null;
        void refresh();
      }, settleTime);
      return;
    }
    await refresh();
  }, [minBackgroundTime, settleTime, log, refresh]);

  const handleBackground = useCallback(() => {
    // A return whose refresh has not started: keep its departure for the next return.
    const isUnhandled = settleTimerRef.current !== null || returnedMeanwhileRef.current;
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = null;
    returnedMeanwhileRef.current = false;
    if (!isUnhandled) backgroundStartRef.current = Date.now();
  }, []);

  useEffect(
    () => () => {
      if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
      returnedMeanwhileRef.current = false;
    },
    [],
  );

  useEffect(() => {
    handleResumeRef.current = handleResume;
  }, [handleResume]);

  // Capacitor app state listener
  useEffect(() => {
    if (!isCapacitorApp()) return;

    let cleanup: (() => void) | undefined;
    let mounted = true;

    const setupListener = async () => {
      try {
        // Dynamic import to avoid issues in non-Capacitor environments
        const { App } = await import('@capacitor/app');

        // Check if component unmounted during async import
        if (!mounted) return;

        const listener = await App.addListener('appStateChange', ({ isActive }) => {
          if (isActive) {
            log('Capacitor: App became active');
            handleResume();
          } else {
            log('Capacitor: App went to background');
            handleBackground();
          }
        });

        // Check again after addListener - if unmounted, clean up immediately
        if (!mounted) {
          listener.remove();
          return;
        }

        cleanup = () => listener.remove();
      } catch {
        // Capacitor plugin not available - this is fine on web
        log('Capacitor App plugin not available');
      }
    };

    setupListener();

    return () => {
      mounted = false;
      cleanup?.();
    };
  }, [handleResume, handleBackground, log]);

  // Web visibility change listener
  useEffect(() => {
    // Skip on Capacitor - use the app state listener instead
    if (isCapacitorApp()) return;

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        log('Web: Page became visible');
        handleResume();
      } else {
        log('Web: Page hidden');
        handleBackground();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [handleResume, handleBackground, log]);
}
