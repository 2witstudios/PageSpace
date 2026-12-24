'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { runPasskeyRegisterExternalCeremony } from '@/components/auth/runPasskeyRegisterExternalCeremony';
import {
  PasskeyRegisterExternalView,
  type PasskeyRegisterExternalStatus,
} from '@/components/auth/PasskeyRegisterExternalView';
import {
  parsePasskeyRegisterExternalParams,
  type PasskeyRegisterExternalFields,
} from '@/components/auth/passkeyExternal';
import { isDesktopPlatform } from '@/lib/desktop-auth';

const HANDOFF_SETTLE_MS = 600;

async function readErrorBody(
  res: Response,
  fallback: string,
): Promise<{ message: string; retryable: boolean }> {
  try {
    const body = (await res.json()) as { error?: string; retryable?: boolean };
    // A failed session check is the retryable 503; treat any 503 the same.
    return { message: body.error || fallback, retryable: body.retryable === true || res.status === 503 };
  } catch {
    return { message: fallback, retryable: res.status === 503 };
  }
}

function PasskeyRegisterExternalContent() {
  const [status, setStatus] = useState<PasskeyRegisterExternalStatus>({
    kind: 'loading',
  });
  const paramsRef = useRef<PasskeyRegisterExternalFields | null>(null);
  const started = useRef(false);
  const unmounted = useRef(false);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Which step a Try again button re-runs: the one whose retryable failure is
  // shown. A reload would drop the token from the URL, so retry re-runs the step
  // with the token still held in memory.
  const retryRef = useRef<'account' | 'ceremony' | null>(null);

  // Read (without spending the token) which account the passkey would be added
  // to, and stop if this browser is already signed in as someone else.
  const loadAccount = useCallback(() => {
    const params = paramsRef.current;
    if (!params) return;
    retryRef.current = 'account';
    setStatus({ kind: 'loading' });
    void (async () => {
      try {
        const res = await fetch('/api/auth/passkey/register/account', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ handoffToken: params.handoffToken }),
        });
        if (unmounted.current) return;
        if (!res.ok) {
          const { message, retryable } = await readErrorBody(res, 'Could not load your account');
          if (unmounted.current) return;
          setStatus({ kind: 'error', message, retryable });
          return;
        }
        const info = (await res.json()) as {
          name: string;
          maskedEmail: string;
          sessionMismatch: boolean;
        };
        if (unmounted.current) return;
        if (info.sessionMismatch) {
          setStatus({ kind: 'session-mismatch' });
          return;
        }
        setStatus({ kind: 'confirm', name: info.name, maskedEmail: info.maskedEmail });
      } catch (err) {
        if (unmounted.current) return;
        // A network error dropped the request before any response; retrying the
        // same in-memory token is the right recovery.
        setStatus({
          kind: 'error',
          message: err instanceof Error ? err.message : 'Unexpected error',
          retryable: true,
        });
      }
    })();
  }, []);

  const onConfirm = useCallback(() => {
    const params = paramsRef.current;
    if (!params) return;
    retryRef.current = 'ceremony';
    setStatus({ kind: 'running' });

    runPasskeyRegisterExternalCeremony({
      handoffToken: params.handoffToken,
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
        } else if (result.sessionMismatch) {
          setStatus({ kind: 'session-mismatch' });
        } else {
          setStatus({
            kind: 'error',
            message: result.error,
            code: result.code,
            retryable: result.retryable,
          });
        }
      })
      .catch((err: unknown) => {
        if (unmounted.current) return;
        setStatus({
          kind: 'error',
          message: err instanceof Error ? err.message : 'Unexpected error',
          retryable: true,
        });
      });
  }, []);

  const onRetry = useCallback(() => {
    if (retryRef.current === 'account') loadAccount();
    else if (retryRef.current === 'ceremony') onConfirm();
  }, [loadAccount, onConfirm]);

  useEffect(() => {
    // Reset on every mount so React StrictMode's dev mount→unmount→remount
    // (the first cleanup sets this true) doesn't leave in-flight work believing
    // the page is gone — which would strand it on "Checking your account…".
    unmounted.current = false;
    if (started.current) return;
    started.current = true;

    const params = parsePasskeyRegisterExternalParams(
      window.location.search,
      window.location.hash,
    );
    if (!params) {
      setStatus({
        kind: 'error',
        message: 'Missing handoff token or device info in the handoff URL.',
      });
      return;
    }
    paramsRef.current = params;

    // Keep the capability-bearing token out of history/back-forward cache.
    if (window.location.hash) {
      window.history.replaceState(
        null,
        '',
        window.location.pathname + window.location.search,
      );
    }

    // This handoff is meant for the system browser. If it is open in the desktop
    // app's own window, don't start anything — point the person to the browser.
    if (isDesktopPlatform()) {
      setStatus({ kind: 'open-in-browser' });
      return;
    }

    // A click is required before the WebAuthn prompt.
    loadAccount();

    return () => {
      unmounted.current = true;
      if (settleTimer.current) clearTimeout(settleTimer.current);
    };
  }, [loadAccount]);

  return (
    <PasskeyRegisterExternalView status={status} onConfirm={onConfirm} onRetry={onRetry} />
  );
}

export default function PasskeyRegisterExternalPage() {
  return (
    <Suspense
      fallback={
        <AuthLayout>
          <div className="flex flex-col items-center gap-4 py-6 text-center">
            <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            <p className="text-sm text-muted-foreground">Preparing passkey prompt…</p>
          </div>
        </AuthLayout>
      }
    >
      <PasskeyRegisterExternalContent />
    </Suspense>
  );
}
