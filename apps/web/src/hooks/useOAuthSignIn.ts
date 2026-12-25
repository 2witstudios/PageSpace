'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { isDesktopPlatform } from '@/lib/desktop-auth';
import { landSignedIn } from '@/lib/imago/land-signed-in';
import { withInviteError } from '@/lib/auth/invite-error';
import { currentDesktopShell, type DesktopShell } from '@/lib/auth/desktop-shell';
import { signinErrorMessage } from '@/app/(standalone)/auth/signin/signin-errors';

const EXTERNAL_AUTH_TIMEOUT_MS = 5 * 60 * 1000;

type OAuthProvider = 'google' | 'apple';

export interface OAuthSigninBodyInput {
  platform: 'web' | 'desktop';
  deviceId: string;
  deviceName: string;
  inviteToken?: string;
  returnUrl?: string;
  /**
   * Which desktop app is asking. Round-trips through the signed OAuth state so
   * the callback deep-links back into THIS app rather than its sibling — the
   * two register different protocol schemes.
   */
  shell?: DesktopShell;
  /**
   * The desktop app's single-use auth-exchange state. Round-trips through the
   * signed OAuth state and comes back on the return deep link, so the app
   * completes only the return for the sign-in it started. Desktop only.
   */
  exchangeState?: string;
}

export const buildOAuthSigninBody = ({
  platform,
  deviceId,
  deviceName,
  inviteToken,
  returnUrl,
  shell,
  exchangeState,
}: OAuthSigninBodyInput): Record<string, string> => ({
  platform,
  deviceId,
  deviceName,
  ...(inviteToken && { inviteToken }),
  ...(returnUrl && { returnUrl }),
  ...(shell && { shell }),
  ...(exchangeState && { exchangeState }),
});

export interface PostNativeAuthRedirectInput {
  isNewUser?: boolean;
  invitedDriveId?: string | null;
  /** Why the invite could not be used; the landing screen says so. */
  inviteError?: string;
  returnUrl?: string;
}

/**
 * Decide where to land a user after a successful native (iOS/Android) OAuth flow.
 *
 * Precedence: invite-consumed drive > returnUrl > new-user welcome > /dashboard.
 * Pure function — extracted so the redirect logic can be tested without
 * rendering the hook.
 */
export const buildPostNativeAuthRedirect = ({
  isNewUser,
  invitedDriveId,
  inviteError,
  returnUrl,
}: PostNativeAuthRedirectInput): string => {
  if (invitedDriveId) return `/d/${invitedDriveId}?invited=1`;
  return withInviteError(returnUrl || (isNewUser ? '/d?welcome=true' : '/d'), inviteError);
};

interface UseOAuthSignInOptions {
  onStart?: () => void;
  onError?: (message: string) => void;
  inviteToken?: string;
  returnUrl?: string;
}

export function useOAuthSignIn({ onStart, onError, inviteToken, returnUrl }: UseOAuthSignInOptions = {}) {
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);
  const [isAppleLoading, setIsAppleLoading] = useState(false);
  const [waitingProvider, setWaitingProvider] = useState<OAuthProvider | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const router = useRouter();

  const reportError = (message: string) => {
    toast.error(message);
    onError?.(message);
  };

  const cancelExternalAuth = useCallback(() => {
    setWaitingProvider(null);
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      if (cleanupRef.current) cleanupRef.current();
    };
  }, []);

  const handleNativeSuccess = async (result: {
    isNewUser?: boolean;
    invitedDriveId?: string | null;
    inviteError?: string;
    returnUrl?: string;
    user?: { id: string; name: string | null; email: string | null; image?: string | null };
  }) => {
    const { useAuthStore } = await import('@/stores/useAuthStore');
    useAuthStore.getState().setAuthFailedPermanently(false);
    if (result.user) {
      useAuthStore.getState().setUser(result.user);
    }
    landSignedIn(buildPostNativeAuthRedirect({
      isNewUser: result.isNewUser,
      invitedDriveId: result.invitedDriveId,
      inviteError: result.inviteError,
      returnUrl: result.returnUrl,
    }), { router });
  };

  const getDeviceInfo = async () => {
    if (isDesktopPlatform() && window.electron) {
      const info = await window.electron.auth.getDeviceInfo();
      return {
        platform: 'desktop' as const,
        deviceId: info.deviceId,
        deviceName: info.deviceName,
        shell: currentDesktopShell(),
      };
    }

    const { getOrCreateDeviceId, getDeviceName } = await import('@/lib/analytics');
    return {
      platform: 'web' as const,
      deviceId: getOrCreateDeviceId(),
      deviceName: getDeviceName(),
      shell: undefined,
    };
  };

  const initiateWebOAuth = async (endpoint: string, provider: OAuthProvider) => {
    const { platform, deviceId, deviceName, shell } = await getDeviceInfo();
    // On desktop, record a single-use exchange state before the sign-in starts
    // and send it along; the callback echoes it on the return deep link so this
    // instance completes only the sign-in it started. Gate on `beginBoundExchange`,
    // which a shell exposes only when its openExternal preserves that state. On a
    // shell without it the renderer forwards none, so the return stays on the
    // in-progress gate (which is what those shells expect).
    const beginBoundExchange =
      platform === 'desktop' ? window.electron?.auth?.beginBoundExchange : undefined;
    let exchangeState: string | undefined;
    if (beginBoundExchange) {
      // The shell exposes this, so it is expected to record a flow and return
      // its state. A null (untrusted sender — no flow recorded) or a thrown
      // error would leave the return unbindable: surface a retryable error
      // rather than quietly downgrade to an unbound sign-in. A shell WITHOUT the
      // capability forwards no state and legitimately uses the in-progress gate.
      let state: string | null = null;
      try {
        state = await beginBoundExchange();
      } catch {
        state = null;
      }
      if (!state) {
        reportError('The desktop app could not prepare for sign-in. Please try again.');
        return;
      }
      exchangeState = state;
    }
    const body = buildOAuthSigninBody({
      platform,
      deviceId,
      deviceName,
      inviteToken,
      returnUrl,
      shell,
      exchangeState,
    });
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (response.ok) {
      const data = await response.json();

      if (isDesktopPlatform() && window.electron?.auth?.openExternal) {
        // Clean up any prior waiting state before starting new attempt
        cancelExternalAuth();

        const result = await window.electron.auth.openExternal(data.url);
        if (!result.success) {
          reportError(result.error || 'Failed to open browser for sign-in');
          return;
        }

        setWaitingProvider(provider);

        timeoutRef.current = setTimeout(() => {
          cancelExternalAuth();
          toast.error('Sign-in timed out. Please try again.');
        }, EXTERNAL_AUTH_TIMEOUT_MS);

        const removeListener = window.electron.on('auth-error', (...args: unknown[]) => {
          const errorData = args[0] as { error?: string } | undefined;
          cancelExternalAuth();
          // The deep link carries either a known error code (auth-error links)
          // or a full sentence (exchange refusals). Turn known codes into their
          // sign-in copy; leave full sentences as they are.
          reportError(errorData?.error ? signinErrorMessage(errorData.error) : 'Authentication failed');
        });
        cleanupRef.current = removeListener;

        return;
      }

      window.location.href = data.url;
    } else {
      const errorData = await response.json();
      reportError(errorData.error || `${provider} sign-in failed. Please try again.`);
    }
  };

  const handleGoogleSignIn = async () => {
    if (isGoogleLoading) return;
    setIsGoogleLoading(true);
    onStart?.();

    try {
      const { isNativeGoogleAuthAvailable, signInWithGoogle: nativeSignIn } =
        await import('@/lib/native-google-auth');

      if (isNativeGoogleAuthAvailable()) {
        const result = await nativeSignIn({
          ...(inviteToken && { inviteToken }),
          ...(returnUrl && { returnUrl }),
        });
        // Deliberately no fall-through to web OAuth on a native failure. There
        // is no working web OAuth inside either native shell — iOS ends on
        // Google's `disallowed_useragent` page in the WebView, Android leaves for
        // the external browser and drops the session in the wrong cookie jar, and
        // the `pagespace://auth-exchange` handoff that would close the gap has no
        // `appUrlOpen` consumer on either platform. Falling through would trade a
        // visible error inside a working app for a silent dead end outside it.
        if (result.success) {
          await handleNativeSuccess(result);
        } else if (result.error !== 'Sign-in cancelled') {
          reportError(result.error || 'Google sign-in failed');
        }
        return;
      }

      await initiateWebOAuth('/api/auth/google/signin', 'google');
    } catch (error) {
      console.error('Google sign-in error:', error);
      reportError('Network error. Please check your connection and try again.');
    } finally {
      setIsGoogleLoading(false);
    }
  };

  const handleAppleSignIn = async () => {
    if (isAppleLoading) return;
    setIsAppleLoading(true);
    onStart?.();

    try {
      const { isNativeAppleAuthAvailable, signInWithApple: nativeSignIn } =
        await import('@/lib/native-apple-auth');

      if (isNativeAppleAuthAvailable()) {
        const result = await nativeSignIn({
          ...(inviteToken && { inviteToken }),
          ...(returnUrl && { returnUrl }),
        });
        // See the Google branch: no fall-through on a native failure.
        if (result.success) {
          await handleNativeSuccess(result);
        } else if (result.error !== 'Sign-in cancelled') {
          reportError(result.error || 'Apple sign-in failed');
        }
        return;
      }

      await initiateWebOAuth('/api/auth/apple/signin', 'apple');
    } catch (error) {
      console.error('Apple sign-in error:', error);
      reportError('Network error. Please check your connection and try again.');
    } finally {
      setIsAppleLoading(false);
    }
  };

  return {
    handleGoogleSignIn,
    handleAppleSignIn,
    isGoogleLoading,
    isAppleLoading,
    isWaitingForExternalAuth: waitingProvider !== null,
    waitingProvider,
    cancelExternalAuth,
  };
}
