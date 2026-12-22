'use client';

import { AuthLayout } from '@/components/auth/AuthLayout';
import { AuthProgressStatus } from '@/components/auth/AuthProgressStatus';
import { HandoffCompleteCard } from '@/components/auth/HandoffCompleteCard';
import type { PasskeyRegisterExternalErrorCode } from '@/components/auth/runPasskeyRegisterExternalCeremony';

export type PasskeyRegisterExternalStatus =
  | { kind: 'running' }
  | { kind: 'redirecting' }
  | { kind: 'complete' }
  | { kind: 'error'; message: string; code?: PasskeyRegisterExternalErrorCode };

export function PasskeyRegisterExternalView({
  status,
}: {
  status: PasskeyRegisterExternalStatus;
}) {
  if (status.kind === 'complete') {
    return (
      <AuthLayout>
        <HandoffCompleteCard variant="passkey-added" />
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      {status.kind === 'error' ? (
        <ErrorState status={status} />
      ) : (
        <AuthProgressStatus
          kind="running"
          title={status.kind === 'redirecting' ? 'Returning to the desktop app…' : 'Adding your passkey…'}
          lines={['Use Touch ID, Windows Hello, or your security key when prompted.']}
        />
      )}
    </AuthLayout>
  );
}

function ErrorState({
  status,
}: {
  status: Extract<PasskeyRegisterExternalStatus, { kind: 'error' }>;
}) {
  if (status.code === 'ALREADY_REGISTERED') {
    return (
      <AuthProgressStatus
        kind="done"
        title="This device is already set up"
        lines={[status.message, 'You can close this window and return to the desktop app.']}
      />
    );
  }

  return (
    <AuthProgressStatus
      kind={status.code === 'CANCELLED' ? 'notice' : 'failed'}
      title={status.code === 'CANCELLED' ? 'Registration cancelled' : 'Registration failed'}
      lines={[status.message, 'You can close this window and try again from the desktop app.']}
    />
  );
}
