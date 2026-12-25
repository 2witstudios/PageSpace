'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { motion } from 'motion/react';
import { Mail } from 'lucide-react';
import {
  AuthLayout,
  AuthDivider,
  OAuthButtons,
  GoogleOneTap,
  PasskeySignupButton,
  MagicLinkForm,
  ExternalAuthWaiting,
} from '@/components/auth';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { useAuthCSRF } from '@/hooks/useAuthCSRF';
import { useDesktopReturn } from '@/hooks/useDesktopReturn';
import { useOAuthSignIn } from '@/hooks/useOAuthSignIn';
import type { InviteContextData } from '@/lib/auth/invite-resolver';
import { AgentBadge } from '@/components/shared/AgentBadge';
import { getPreferredBrowserName } from '@/lib/auth/browser-detection';
import { useInAppBrowserNotice } from '@/hooks/useInAppBrowserNotice';
import { isV3AuthEnabled } from '@/lib/imago/v3-auth-enabled';
import { AuthLegalNotice } from '@/components/auth/AuthLegalNotice';
import { InAppBrowserNotice } from '@/components/auth/InAppBrowserNotice';
import { cn } from '@/lib/utils';
import { V3_BODY, V3_HEADING, V3_LINK, V3_TEXT_BUTTON } from '@/components/auth/auth-v3-styles';
import { AgentAuthLink } from '@/components/agent-auth/AgentAuthLink';
import { useResetWithoutSession } from './useResetWithoutSession';

interface SignUpClientProps {
  inviteToken?: string;
  inviteContext?: InviteContextData;
  returnUrl?: string;
}

export function SignUpClient({ inviteToken, inviteContext, returnUrl }: SignUpClientProps) {
  const [error, setError] = useState<string | null>(null);
  const [showMagicLink, setShowMagicLink] = useState(false);
  const [linkSent, setLinkSent] = useState(false);
  const inAppInfo = useInAppBrowserNotice();
  const router = useRouter();
  const { csrfToken, refreshToken } = useAuthCSRF();
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const {
    handleGoogleSignIn,
    handleAppleSignIn,
    isGoogleLoading,
    isAppleLoading,
    isWaitingForExternalAuth,
    waitingProvider,
    cancelExternalAuth,
  } = useOAuthSignIn({
    onStart: () => setError(null),
    onError: (msg) => setError(msg),
    ...(inviteToken && { inviteToken }),
    ...(returnUrl && { returnUrl }),
  });
  useDesktopReturn(returnUrl, false);
  useResetWithoutSession();

  const isAnyLoading = isGoogleLoading || isAppleLoading || passkeyLoading;

  // A genuine in-app browser cannot complete Google's web OAuth, so open the
  // magic-link form for it. The Capacitor shell never reports in-app (native
  // Google works there), so this leaves the app's sign-in screen alone.
  useEffect(() => {
    if (inAppInfo.isInApp) setShowMagicLink(true);
  }, [inAppInfo.isInApp]);

  const browserName = getPreferredBrowserName() ?? 'your browser';
  const appLabel = inAppInfo.appName ?? 'this app';
  // The v3 look is only applied when Imago is enabled; classic markup is unchanged.
  const v3 = isV3AuthEnabled();

  // v3: once a link is sent, "Check your email" takes the whole card (board C-Auth-CheckEmail).
  const checkEmailOnly = v3 && linkSent;

  // Classic shows the Google One Tap opt-in first; v3 puts it last, so the heading leads.
  const oneTap = (
    <GoogleOneTap
      autoSelect={false}
      cancelOnTapOutside={true}
      context="signup"
      {...(inviteToken && { inviteToken })}
    />
  );

  const agentLink = <AgentAuthLink mode="signup" imago={v3} {...(returnUrl && { nextPath: returnUrl })} />;

  return (
    <AuthLayout>
      {!v3 && oneTap}

      {!checkEmailOnly && (
        <>
          {!v3 && inAppInfo.isInApp && (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3 }}
              className="mb-6"
            >
              <Alert variant="warning">
                <AlertTitle>Google sign-in is blocked in {appLabel}</AlertTitle>
                <AlertDescription>
                  Use a magic link below, or open this page in {browserName} to sign in with Google.
                </AlertDescription>
              </Alert>
            </motion.div>
          )}

          {inviteContext && (
            <motion.div
              className={
                v3
                  ? 'mb-6 rounded-[10px] border border-primary/20 bg-primary-soft px-3.5 py-3 text-[13.5px] leading-[1.5]'
                  : 'mb-6 rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm dark:border-blue-900 dark:bg-blue-950/40'
              }
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3 }}
            >
              <p className={v3 ? 'text-foreground' : 'text-gray-900 dark:text-gray-100'}>
                {inviteContext.kind === 'connection' ? (
                  <>
                    <span className="font-semibold">{inviteContext.inviterName}</span>
                    <AgentBadge accountType={inviteContext.inviterAccountType} className="ml-1 align-middle" />
                    {' '}wants to connect with you on PageSpace.
                  </>
                ) : (
                  <>
                    {v3 ? 'You’re joining' : "You're joining"}{' '}
                    <span className={v3 ? 'font-semibold text-auth-link' : 'font-semibold text-blue-700 dark:text-blue-300'}>
                      {inviteContext.driveName}
                    </span>
                    , invited by{' '}
                    <span className="font-semibold">{inviteContext.inviterName}</span>
                    <AgentBadge accountType={inviteContext.inviterAccountType} className="ml-1 align-middle" />.
                  </>
                )}
              </p>
            </motion.div>
          )}

          <motion.div
            className={v3 ? 'mb-[22px] text-left' : 'mb-8 text-center'}
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4 }}
          >
            <h1
              className={
                v3
                  ? V3_HEADING
                  : 'text-3xl font-bold tracking-tight text-gray-900 dark:text-white'
              }
            >
              Get on the same page.
            </h1>
            <p className={v3 ? V3_BODY : 'mt-2 text-sm text-muted-foreground'}>
              {v3 ? 'Create your free workspace in seconds.' : 'Create your free workspace in seconds'}
            </p>
            {v3 && inAppInfo.isInApp && <InAppBrowserNotice appLabel={appLabel} browserName={browserName} />}
          </motion.div>

          {error && (
            <motion.p
              role="alert"
              className={v3 ? 'mb-4 text-sm text-auth-danger' : 'mb-4 text-center text-sm text-red-500'}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
            >
              {error}
            </motion.p>
          )}

          {csrfToken && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.2, duration: 0.3 }}
            >
              <PasskeySignupButton
                csrfToken={csrfToken}
                refreshToken={refreshToken}
                onEmailExists={() => {
                  router.push(returnUrl ? `/auth/signin?next=${encodeURIComponent(returnUrl)}` : '/auth/signin');
                }}
                onLoadingChange={setPasskeyLoading}
                disabled={isAnyLoading}
                inviteToken={inviteToken}
                lockedEmail={inviteContext?.email}
                {...(returnUrl && { nextPath: returnUrl })}
              />
            </motion.div>
          )}

          <AuthDivider delay={0.3} />

          {isWaitingForExternalAuth ? (
            <ExternalAuthWaiting provider={waitingProvider} onCancel={cancelExternalAuth} />
          ) : (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.35, duration: 0.3 }}
            >
              <OAuthButtons
                onGoogleClick={handleGoogleSignIn}
                onAppleClick={handleAppleSignIn}
                disabled={isAnyLoading}
                isGoogleLoading={isGoogleLoading}
                isAppleLoading={isAppleLoading}
              />
            </motion.div>
          )}
        </>
      )}

      <motion.div
        className={v3 ? undefined : 'mt-4'}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 0.45, duration: 0.3 }}
      >
        {showMagicLink ? (
          <div id="magic-link-form" className={v3 ? cn(!checkEmailOnly && 'mt-5') : 'mt-2'}>
            <MagicLinkForm onSentChange={setLinkSent} {...(inviteToken && { inviteToken })} {...(returnUrl && { nextPath: returnUrl })} />
          </div>
        ) : v3 ? null : (
          <button
            type="button"
            aria-expanded={showMagicLink}
            aria-controls="magic-link-form"
            className="flex w-full items-center justify-center gap-2 py-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
            onClick={() => setShowMagicLink(true)}
          >
            <Mail className="h-4 w-4" />
            Or sign up with email link
          </button>
        )}
        {v3 && !checkEmailOnly && (
          <div className="mt-4 flex flex-wrap items-center gap-x-4 empty:hidden">
            {!showMagicLink && (
              <button type="button" className={V3_TEXT_BUTTON} onClick={() => setShowMagicLink(true)}>
                Sign up with an email link
              </button>
            )}
            {agentLink}
          </div>
        )}
      </motion.div>

      {!checkEmailOnly && (
        <>
          {!v3 && agentLink}
          {v3 && <AuthLegalNotice />}

          <motion.div
            className={v3 ? 'mt-[22px] text-left' : 'mt-8 text-center'}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.55, duration: 0.3 }}
          >
            <p className={v3 ? 'text-[13px] text-muted-foreground' : 'text-sm text-muted-foreground'}>
              Already have an account?{' '}
              <Link
                href={returnUrl ? `/auth/signin?next=${encodeURIComponent(returnUrl)}` : '/auth/signin'}
                className={v3 ? V3_LINK : 'font-medium text-blue-600 hover:text-blue-500 dark:text-blue-400 dark:hover:text-blue-300'}
              >
                {v3 ? 'Sign in' : 'Log in'}
              </Link>
            </p>
          </motion.div>
        </>
      )}

      {v3 && !checkEmailOnly && <div className="mt-5 empty:hidden">{oneTap}</div>}
    </AuthLayout>
  );
}
