'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { AuthProgressStatus } from '@/components/auth/AuthProgressStatus';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { HandoffCompleteCard } from '@/components/auth/HandoffCompleteCard';
import { runPasskeyExternalCeremony } from '@/components/auth/runPasskeyExternalCeremony';
import { parsePasskeyExternalParams } from '@/components/auth/passkeyExternal';

type Status =
  | { kind: 'running' }
  | { kind: 'redirecting' }
  | { kind: 'complete' }
  | { kind: 'error'; message: string };

const HANDOFF_SETTLE_MS = 600;

function PasskeyExternalContent() {
  const [status, setStatus] = useState<Status>({ kind: 'running' });
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    let unmounted = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const params = parsePasskeyExternalParams(window.location.search);
    if (!params) {
      setStatus({ kind: 'error', message: 'Missing desktop device info in the handoff URL.' });
      return;
    }

    runPasskeyExternalCeremony({
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      shell: params.shell,
    })
      .then((result) => {
        if (unmounted) return;
        if (result.ok) {
          setStatus({ kind: 'redirecting' });
          window.location.href = result.deepLink;
          settleTimer = setTimeout(() => {
            if (unmounted) return;
            setStatus({ kind: 'complete' });
          }, HANDOFF_SETTLE_MS);
        } else {
          setStatus({ kind: 'error', message: result.error });
        }
      })
      .catch((err: unknown) => {
        if (unmounted) return;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = undefined;
        }
        setStatus({
          kind: 'error',
          message: err instanceof Error ? err.message : 'Unexpected error',
        });
      });

    return () => {
      unmounted = true;
      if (settleTimer) clearTimeout(settleTimer);
    };
  }, []);

  if (status.kind === 'complete') {
    return (
      <AuthLayout>
        <HandoffCompleteCard variant="signed-in" />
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
