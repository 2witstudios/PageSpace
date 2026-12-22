'use client';

import { useState, useEffect, useCallback } from 'react';
import { MarketingLink } from '@/components/ui/MarketingLink';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Mail, ArrowLeft, Loader2, CheckCircle } from 'lucide-react';
import { getMagicLinkPlatformFields } from '@/lib/auth/magic-link-platform-fields';
import { useCapacitor } from '@/hooks/useCapacitor';
import { isV3AuthEnabled } from '@/lib/imago/v3-auth-enabled';
import { cn } from '@/lib/utils';
import { AuthStatusCard } from './AuthStatusCard';
import { V3_QUIET_BUTTON, authControlClass, authPrimaryClass } from './auth-v3-styles';

type FormState = 'input' | 'sending' | 'sent' | 'error';

export interface MagicLinkFormProps {
  // Same-origin redirect target the user originally aimed at. Caller
  // (signin/page.tsx) is the source of truth for safety; the form just
  // forwards it. Send route + verify route both re-validate.
  nextPath?: string;
  // Invite token to bind to the magic link. When set, the verify route
  // consumes the invite atomically with authentication and redirects to
  // /dashboard/<driveId>?invited=1 — no `next=` needed for invite flows.
  inviteToken?: string;
  /** Told when the "Check your email" confirmation appears or is dismissed, so the page can give it the whole card. */
  onSentChange?: (sent: boolean) => void;
}

export function MagicLinkForm({ nextPath, inviteToken, onSentChange }: MagicLinkFormProps = {}) {
  // Resolved after mount, never during render — the shell is a `window` fact
  // the server does not have.
  const { isIOS } = useCapacitor();
  // The v3 look is only applied when Imago is enabled; classic markup is unchanged.
  const v3 = isV3AuthEnabled();
  const [email, setEmail] = useState('');
  const [acceptedTos, setAcceptedTos] = useState(false);
  const [formState, setFormState] = useState<FormState>('input');
  const [isResending, setIsResending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [retryAfterSeconds, setRetryAfterSeconds] = useState(0);

  const isSent = formState === 'sent';
  useEffect(() => {
    onSentChange?.(isSent);
  }, [isSent, onSentChange]);

  // Cooldown timer after successful send
  useEffect(() => {
    if (cooldownSeconds <= 0) return;

    const timer = setInterval(() => {
      setCooldownSeconds((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [cooldownSeconds]);

  // Rate limit retry timer
  useEffect(() => {
    if (retryAfterSeconds <= 0) return;

    const timer = setInterval(() => {
      setRetryAfterSeconds((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          setFormState('input');
          setError(null);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [retryAfterSeconds]);

  const sendLink = useCallback(async (resend: boolean) => {
    if (formState === 'sending' || isResending) return;
    if (cooldownSeconds > 0) return;
    // Submit-time guard: the button is disabled until acceptedTos, but a
    // programmatic / Enter-key submit could still fire. Refuse to send a
    // payload that would record consent without an actual checkbox tick.
    if (!acceptedTos) {
      setFormState('error');
      setError('Please accept the Terms and Privacy Policy to continue.');
      return;
    }

    // A resend keeps the confirmation on screen; only a failure goes back to the form.
    if (resend) setIsResending(true);
    else setFormState('sending');
    setError(null);

    try {
      // Fetch login CSRF token first
      const csrfResponse = await fetch('/api/auth/login-csrf', {
        credentials: 'include',
      });

      if (!csrfResponse.ok) {
        throw new Error('Failed to initialize security token');
      }

      const { csrfToken } = (await csrfResponse.json()) as { csrfToken: string };

      const platformFields = await getMagicLinkPlatformFields();

      // Send magic link request
      const response = await fetch('/api/auth/magic-link/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Login-CSRF-Token': csrfToken,
        },
        credentials: 'include',
        body: JSON.stringify({
          email: email.trim(),
          tosAccepted: acceptedTos,
          ...platformFields,
          ...(nextPath && { next: nextPath }),
          ...(inviteToken && { inviteToken }),
        }),
      });

      if (response.status === 429) {
        // Rate limited
        const data = (await response.json()) as { retryAfter?: number; message?: string };
        const retryAfter = data.retryAfter || 60;
        setRetryAfterSeconds(retryAfter);
        setFormState('error');
        setError(`Too many requests. Please try again in ${formatSeconds(retryAfter)}.`);
        return;
      }

      if (response.status === 403) {
        // CSRF error
        const data = (await response.json()) as { details?: string; error?: string };
        setFormState('error');
        setError(data.details || 'Security verification failed. Please refresh the page.');
        return;
      }

      if (!response.ok) {
        const data = (await response.json()) as { error?: string; message?: string };
        setFormState('error');
        setError(data.error || 'Failed to send magic link. Please try again.');
        return;
      }

      // Desktop shell only: mark an auth flow in progress (finding L9) BEFORE
      // showing confirmation. The emailed link opens in the user's browser,
      // outside this shell, so the pagespace:// deep link it fires cannot
      // carry the flow state back — the main process accepts it via the
      // in-progress-flow gate instead. A rejected bridge call or a null state
      // (untrusted sender — the main process never records a flow) would leave
      // that gate closed: the later deep link would be rejected and the
      // desktop app would stay signed out. Surface a retryable error instead
      // of a confirmation that promises a sign-in that cannot complete.
      const beginExchange = window.electron?.auth?.beginExchange;
      if (beginExchange) {
        try {
          const state = await beginExchange();
          if (!state) {
            throw new Error('Desktop auth bridge returned no flow state');
          }
        } catch {
          setFormState('error');
          setError(
            'Your sign-in link was emailed, but the desktop app failed to prepare for sign-in. Please try again.'
          );
          return;
        }
      }

      // Success - show confirmation
      setFormState('sent');
      setCooldownSeconds(60); // 60 second cooldown before allowing resend
      toast.success('Check your email for a sign-in link');
    } catch (err) {
      console.error('Magic link error:', err);
      setFormState('error');
      setError('Network error. Please check your connection and try again.');
    } finally {
      setIsResending(false);
    }
  }, [email, formState, isResending, cooldownSeconds, nextPath, inviteToken, acceptedTos]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendLink(false);
  };

  const handleResend = () => void sendLink(true);

  const handleReset = useCallback(() => {
    setFormState('input');
    setError(null);
    setEmail('');
    setAcceptedTos(false);
    setCooldownSeconds(0);
    setRetryAfterSeconds(0);
  }, []);

  // Sent state - show confirmation
  if (formState === 'sent' && v3) {
    return (
      <AuthStatusCard
        icon={<Mail className="size-[22px]" />}
        title="Check your email"
        action={
          <>
            <Button
              type="button"
              variant="outline"
              className={cn('w-full', authControlClass())}
              disabled={cooldownSeconds > 0 || isResending}
              onClick={handleResend}
            >
              {cooldownSeconds > 0 ? `Resend in ${cooldownSeconds}s` : 'Resend link'}
            </Button>
            {/* Off during a resend: its late reply would replace the emptied form with this card. */}
            <button type="button" className={V3_QUIET_BUTTON} disabled={isResending} onClick={handleReset}>
              <ArrowLeft className="h-4 w-4" />
              Try a different email
            </button>
          </>
        }
      >
        <p>
          We sent a sign-in link to <strong className="font-semibold text-foreground">{email}</strong>
        </p>
        <p>The link expires in 5 minutes. Check your spam folder if you don&apos;t see it.</p>
        {/* iOS only, for the reason given on the classic card below. */}
        {isIOS && <p>Open the link on this device and it will sign you in here.</p>}
      </AuthStatusCard>
    );
  }

  if (formState === 'sent') {
    return (
      <div className="space-y-4">
        <div className="flex flex-col items-center gap-3 py-4">
          <div className="rounded-full bg-green-100 dark:bg-green-900/30 p-3">
            <CheckCircle className="h-6 w-6 text-green-600 dark:text-green-400" />
          </div>
          <div className="text-center">
            <h3 className="font-medium text-lg">Check your email</h3>
            <p className="text-muted-foreground text-sm mt-1">
              We sent a sign-in link to{' '}
              <span className="font-medium text-foreground">{email}</span>
            </p>
          </div>
        </div>

        <p className="text-center text-xs text-muted-foreground">
          The link expires in 5 minutes. Check your spam folder if you don&apos;t see it.
        </p>
        {/* iOS only, deliberately: the promise is true exactly where the app
            can receive the link. Android registers no https intent-filter yet
            (see apps/android/README.md), so its tap opens Chrome and signs
            Chrome in — telling an Android user otherwise would be a lie. */}
        {isIOS && (
          <p className="text-center text-xs text-muted-foreground">
            Open the link on this device and it will sign you in here.
          </p>
        )}

        <div className="flex flex-col gap-2">
          <Button
            type="button"
            variant="outline"
            className="w-full"
            disabled={cooldownSeconds > 0 || isResending}
            onClick={handleResend}
          >
            {cooldownSeconds > 0 ? (
              `Resend in ${cooldownSeconds}s`
            ) : (
              'Resend link'
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="w-full"
            disabled={isResending}
            onClick={handleReset}
          >
            <ArrowLeft className="mr-2 h-4 w-4" />
            Try a different email
          </Button>
        </div>
      </div>
    );
  }

  // Input state - show form
  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="grid gap-2">
        <Label htmlFor="magic-link-email">Email</Label>
        <div className="relative">
          <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            id="magic-link-email"
            type="email"
            placeholder="you@example.com"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className={cn('pl-10', authControlClass())}
            disabled={formState === 'sending'}
            autoComplete="email webauthn"
            autoFocus
          />
        </div>
      </div>

      <div className="flex items-start gap-2">
        <Checkbox
          id="magic-link-tos"
          checked={acceptedTos}
          onCheckedChange={(checked) => setAcceptedTos(checked === true)}
          disabled={formState === 'sending'}
          className="mt-0.5"
        />
        <Label
          htmlFor="magic-link-tos"
          className="block text-xs font-normal leading-normal text-muted-foreground"
        >
          I agree to PageSpace&apos;s{' '}
          <MarketingLink href="/terms" className="underline hover:text-foreground">
            Terms
          </MarketingLink>
          {' '}and{' '}
          <MarketingLink href="/privacy" className="underline hover:text-foreground">
            Privacy Policy
          </MarketingLink>
          , and I&apos;m at least 16 years old. AI features send the content you use them with to
          OpenRouter and the model provider you choose.
        </Label>
      </div>

      {error && (
        <div role="alert" className={v3 ? 'text-sm text-auth-danger' : 'text-sm text-red-500 dark:text-red-400'}>
          {error}
          {retryAfterSeconds > 0 && (
            <span className="font-medium ml-1">
              ({formatSeconds(retryAfterSeconds)} remaining)
            </span>
          )}
        </div>
      )}

      <Button
        type="submit"
        className={cn('w-full', authPrimaryClass())}
        disabled={formState === 'sending' || retryAfterSeconds > 0 || !acceptedTos}
      >
        {formState === 'sending' ? (
          <div className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Sending link...</span>
          </div>
        ) : (
          'Email me a sign-in link'
        )}
      </Button>

    </form>
  );
}

function formatSeconds(seconds: number): string {
  if (seconds < 60) {
    return `${seconds} second${seconds !== 1 ? 's' : ''}`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (remainingSeconds === 0) {
    return `${minutes} minute${minutes !== 1 ? 's' : ''}`;
  }
  return `${minutes}m ${remainingSeconds}s`;
}
