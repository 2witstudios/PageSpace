'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { motion } from 'motion/react';
import {
  AuthLayout,
  AuthDivider,
  OAuthButtons,
  GoogleOneTap,
  PasskeySignupButton,
  MagicLinkForm,
  ExternalAuthWaiting,
} from '@/components/auth';
import { useAuthCSRF } from '@/hooks/useAuthCSRF';
import { useDesktopReturn } from '@/hooks/useDesktopReturn';
import { useOAuthSignIn } from '@/hooks/useOAuthSignIn';
import type { InviteContextData } from '@/lib/auth/invite-resolver';
import { AgentBadge } from '@/components/shared/AgentBadge';
import { getPreferredBrowserName } from '@/lib/auth/browser-detection';
import { useInAppBrowserNotice } from '@/hooks/useInAppBrowserNotice';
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

  // Once a link is sent, "Check your email" takes the whole card (board C-Auth-CheckEmail).
  const checkEmailOnly = linkSent;

  // Google One Tap comes last, so the heading leads.
  const oneTap = (
    <GoogleOneTap
      autoSelect={false}
      cancelOnTapOutside={true}
      context="signup"
      {...(inviteToken && { inviteToken })}
    />
  );

  const agentLink = <AgentAuthLink mode="signup" {...(returnUrl && { nextPath: returnUrl })} />;

  return (
    <AuthLayout>
      {!checkEmailOnly && (
        <>
          {inviteContext && (
            <motion.div
              className="mb-6 rounded-[10px] border border-primary/20 bg-primary-soft px-3.5 py-3 text-[13.5px] leading-[1.5]"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3 }}
            >
              <p className="text-foreground">
                {inviteContext.kind === 'connection' ? (
                  <>
                    <span className="font-semibold">{inviteContext.inviterName}</span>
                    <AgentBadge accountType={inviteContext.inviterAccountType} className="ml-1 align-middle" />
                    {' '}wants to connect with you on PageSpace.
                  </>
                ) : (
                  <>
                    You’re joining{' '}
                    <span className="font-semibold text-auth-link">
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
            className="mb-[22px] text-left"
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4 }}
          >
            <h1 className={V3_HEADING}>
              Get on the same page.
            </h1>
            <p className={V3_BODY}>
              Create your free workspace in seconds.
            </p>
            {inAppInfo.isInApp && <InAppBrowserNotice appLabel={appLabel} browserName={browserName} />}
          </motion.div>

          {error && (
            <motion.p
              role="alert"
              className="mb-4 text-sm text-auth-danger"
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

          <AuthDivider />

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
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 0.45, duration: 0.3 }}
      >
        {showMagicLink ? (
          <div id="magic-link-form" className={cn(!checkEmailOnly && 'mt-5')}>
            <MagicLinkForm onSentChange={setLinkSent} {...(inviteToken && { inviteToken })} {...(returnUrl && { nextPath: returnUrl })} />
          </div>
        ) : null}
        {!checkEmailOnly && (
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
          <AuthLegalNotice />

          <motion.div
            className="mt-[22px] text-left"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.55, duration: 0.3 }}
          >
            <p className="text-[13px] text-muted-foreground">
              Already have an account?{' '}
              <Link
                href={returnUrl ? `/auth/signin?next=${encodeURIComponent(returnUrl)}` : '/auth/signin'}
                className={V3_LINK}
              >
                Sign in
              </Link>
            </p>
          </motion.div>
        </>
      )}

      {!checkEmailOnly && <div className="mt-5 empty:hidden">{oneTap}</div>}
    </AuthLayout>
  );
}
