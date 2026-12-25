'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AuthProgressStatus } from '@/components/auth/AuthProgressStatus';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { HandoffCompleteCard } from '@/components/auth/HandoffCompleteCard';
import { FullPageLink } from '@/components/auth/FullPageLink';
import { authControlClass } from '@/components/auth/auth-v3-styles';
import { Button } from '@/components/ui/button';
import { runPasskeyExternalCeremony } from '@/components/auth/runPasskeyExternalCeremony';
import {
  parsePasskeyExternalParams,
  type PasskeyExternalDeviceFields,
} from '@/components/auth/passkeyExternal';
import { isDesktopPlatform } from '@/lib/desktop-auth';

type Status =
  | { kind: 'idle' }
  | { kind: 'open-in-browser' }
  | { kind: 'running' }
  | { kind: 'redirecting' }
  | { kind: 'complete' }
  | { kind: 'error'; message: string };

const HANDOFF_SETTLE_MS = 600;

function PasskeyExternalContent() {
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const paramsRef = useRef<PasskeyExternalDeviceFields | null>(null);
  const started = useRef(false);
  const unmounted = useRef(false);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    // Reset on every mount so React StrictMode's dev mount→unmount→remount
    // (the first cleanup sets this true) doesn't make a later sign-in click
    // believe the page is gone and swallow its result.
    unmounted.current = false;
    if (started.current) return;
    started.current = true;

    const params = parsePasskeyExternalParams(window.location.search);
    if (!params) {
      setStatus({ kind: 'error', message: 'Missing desktop device info in the handoff URL.' });
      return;
    }
    paramsRef.current = params;

    // Meant for the system browser; if it is open in the desktop app's own
    // window, point the person to the browser instead of prompting here.
    if (isDesktopPlatform()) {
      setStatus({ kind: 'open-in-browser' });
      return;
    }

    return () => {
      unmounted.current = true;
      if (settleTimer.current) clearTimeout(settleTimer.current);
    };
  }, []);

  const onSignIn = useCallback(() => {
    const params = paramsRef.current;
    if (!params) return;
    setStatus({ kind: 'running' });

    runPasskeyExternalCeremony({
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      shell: params.shell,
    })
      .then((result) => {
        if (unmounted.current) return;
        if (result.ok) {
          setStatus({ kind: 'redirecting' });
          window.location.href = result.deepLink;
          settleTimer.current = setTimeout(() => {
            if (unmounted.current) return;
            setStatus({ kind: 'complete' });
          }, HANDOFF_SETTLE_MS);
        } else {
          setStatus({ kind: 'error', message: result.error });
        }
      })
      .catch((err: unknown) => {
        if (unmounted.current) return;
        if (settleTimer.current) {
          clearTimeout(settleTimer.current);
          settleTimer.current = undefined;
        }
        setStatus({
          kind: 'error',
          message: err instanceof Error ? err.message : 'Unexpected error',
        });
      });
  }, []);

  if (status.kind === 'complete') {
    return (
      <AuthLayout>
        <HandoffCompleteCard variant="signed-in" />
      </AuthLayout>
    );
  }

  if (status.kind === 'open-in-browser') {
    return (
      <AuthLayout>
        <AuthProgressStatus
          kind="notice"
          title="Open PageSpace in your browser"
          lines={['Signing in with a passkey happens in your web browser. Open PageSpace there to continue.']}
          action={
            <Button asChild variant="outline" size="sm" className={authControlClass()}>
              <FullPageLink href="/">Go to PageSpace</FullPageLink>
            </Button>
          }
        />
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      {status.kind === 'error' ? (
        <AuthProgressStatus
          kind="failed"
          title="Sign-in failed"
          lines={[status.message, 'You can close this window and try again from the desktop app.']}
        />
      ) : status.kind === 'idle' ? (
        <AuthProgressStatus
          kind="notice"
          title="Sign in with your passkey"
          lines={['Use Touch ID, Windows Hello, or your security key to sign in to the desktop app.']}
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={authControlClass()}
              onClick={onSignIn}
            >
              Sign in with a passkey
            </Button>
          }
        />
      ) : (
        <AuthProgressStatus
          kind="running"
          title={status.kind === 'redirecting' ? 'Returning to the desktop app…' : 'Complete your passkey prompt'}
          lines={['Use Touch ID, Windows Hello, or your security key when prompted.']}
        />
      )}
    </AuthLayout>
  );
}

export default function PasskeyExternalPage() {
  return (
    <Suspense
      fallback={
        <AuthLayout>
          <AuthProgressStatus kind="running" title="Preparing passkey prompt…" />
        </AuthLayout>
      }
    >
      <PasskeyExternalContent />
    </Suspense>
  );
}
