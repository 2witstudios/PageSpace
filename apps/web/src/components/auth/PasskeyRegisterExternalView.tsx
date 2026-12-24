'use client';

import { AuthLayout } from '@/components/auth/AuthLayout';
import { AuthProgressStatus } from '@/components/auth/AuthProgressStatus';
import { HandoffCompleteCard } from '@/components/auth/HandoffCompleteCard';
import { FullPageLink } from '@/components/auth/FullPageLink';
import { authControlClass } from '@/components/auth/auth-v3-styles';
import { Button } from '@/components/ui/button';
import type { PasskeyRegisterExternalErrorCode } from '@/components/auth/runPasskeyRegisterExternalCeremony';

/** Longest account name we echo back, so a long one can't distort the card. */
const MAX_NAME_LENGTH = 64;

/**
 * The account name is chosen by the account holder, so it is untrusted display
 * data. Strip control/format/invisible characters (`\p{C}`, which also removes
 * zero-width spaces and joiners) and collapse any run of whitespace or Unicode
 * space separators (`\p{Z}`, e.g. the full-width space U+3000) to one ASCII
 * space, so it can't forge a second "Email: …"-style line or push the layout
 * around. Count and cap by code point (`Array.from`) so an emoji or combined
 * character isn't split mid-sequence. An empty result falls back to a label.
 */
function sanitizeAccountName(raw: string): string {
  const cleaned = raw
    .replace(/\p{C}/gu, '')
    .replace(/[\s\p{Z}]+/gu, ' ')
    .trim();
  if (!cleaned) return 'Unnamed account';
  const chars = Array.from(cleaned);
  if (chars.length > MAX_NAME_LENGTH) {
    return `${chars.slice(0, MAX_NAME_LENGTH - 1).join('')}…`;
  }
  return cleaned;
}

export type PasskeyRegisterExternalStatus =
  | { kind: 'loading' }
  | { kind: 'confirm'; name: string; maskedEmail: string }
  | { kind: 'open-in-browser' }
  | { kind: 'session-mismatch' }
  | { kind: 'running' }
  | { kind: 'redirecting' }
  | { kind: 'complete' }
  | { kind: 'error'; message: string; code?: PasskeyRegisterExternalErrorCode; retryable?: boolean };

export function PasskeyRegisterExternalView({
  status,
  onConfirm,
  onRetry,
}: {
  status: PasskeyRegisterExternalStatus;
  /** Starts the WebAuthn registration. Called only from the confirm step. */
  onConfirm: () => void;
  /** Re-runs the step that failed. Only shown for a retryable error. */
  onRetry?: () => void;
}) {
  if (status.kind === 'complete') {
    return (
      <AuthLayout>
        <HandoffCompleteCard variant="passkey-added" />
      </AuthLayout>
    );
  }

  if (status.kind === 'open-in-browser') {
    return (
      <AuthLayout>
        <AuthProgressStatus
          kind="notice"
          title="Open PageSpace in your browser"
          lines={['Adding a passkey happens in your web browser. Open PageSpace there to add it.']}
          action={
            <Button asChild variant="outline" size="sm" className={authControlClass()}>
              <FullPageLink href="/">Go to PageSpace</FullPageLink>
            </Button>
          }
        />
      </AuthLayout>
    );
  }

  if (status.kind === 'session-mismatch') {
    return (
      <AuthLayout>
        <AuthProgressStatus
          kind="notice"
          title="You're signed in as a different account"
          lines={[
            'This browser is signed in as someone else, so a passkey would be added to the wrong account.',
            'Sign out here, then open the link from the desktop app again.',
          ]}
          action={
            <Button asChild variant="outline" size="sm" className={authControlClass()}>
              <FullPageLink href="/">Go to PageSpace</FullPageLink>
            </Button>
          }
        />
      </AuthLayout>
    );
  }

  if (status.kind === 'confirm') {
    // The name is chosen by the account holder, so it is untrusted: sanitized,
    // length-capped, and rendered as a labelled field with the value isolated
    // in <bdi> (its own bidi context) so it can't reorder the surrounding text.
    // The email (server-masked, trusted shape) is shown first so the account is
    // identified by a field the name can't be mistaken for.
    const name = sanitizeAccountName(status.name);
    return (
      <AuthLayout>
        <AuthProgressStatus
          kind="notice"
          title="Add a passkey to this account?"
          lines={[
            <span key="email">
              <span className="font-medium">Email:</span> {status.maskedEmail}
            </span>,
            <span key="name">
              <span className="font-medium">Name:</span> <bdi>{name}</bdi>
            </span>,
            'Only continue if you just chose Add passkey in the PageSpace desktop app.',
          ]}
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={authControlClass()}
              onClick={onConfirm}
            >
              Add passkey
            </Button>
          }
        />
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      {status.kind === 'error' ? (
        <ErrorState status={status} onRetry={onRetry} />
      ) : (
        <AuthProgressStatus
          kind="running"
          title={
            status.kind === 'redirecting'
              ? 'Returning to the desktop app…'
              : status.kind === 'loading'
                ? 'Checking your account…'
                : 'Adding your passkey…'
          }
          lines={
            status.kind === 'loading'
              ? []
              : ['Use Touch ID, Windows Hello, or your security key when prompted.']
          }
        />
      )}
    </AuthLayout>
  );
}

function ErrorState({
  status,
  onRetry,
}: {
  status: Extract<PasskeyRegisterExternalStatus, { kind: 'error' }>;
  onRetry?: () => void;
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

  // A retryable failure (e.g. the session couldn't be checked) can be retried in
  // place: the handoff token is held in memory, so a Try again button re-runs
  // the step — a page reload would drop the token from the URL and can't.
  if (status.retryable && onRetry) {
    return (
      <AuthProgressStatus
        kind="notice"
        title="Something went wrong"
        lines={[status.message]}
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={authControlClass()}
            onClick={onRetry}
          >
            Try again
          </Button>
        }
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
