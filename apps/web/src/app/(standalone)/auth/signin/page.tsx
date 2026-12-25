"use client";

import { useSearchParams } from "next/navigation";
import { useState, useEffect, Suspense } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { motion } from "motion/react";
import {
  AuthLayout,
  AuthDivider,
  OAuthButtons,
  GoogleOneTap,
  MagicLinkForm,
  PasskeyLoginButton,
  ExternalAuthWaiting,
} from "@/components/auth";
import { useAuthCSRF } from "@/hooks/useAuthCSRF";
import { useCapacitor } from "@/hooks/useCapacitor";
import { useOAuthSignIn } from "@/hooks/useOAuthSignIn";
import { isOnPrem } from "@/lib/deployment-mode";
import { resolveSigninNext } from "@/lib/auth/resolve-signin-next";
import { useDesktopReturn } from "@/hooks/useDesktopReturn";
import { getPreferredBrowserName } from "@/lib/auth/browser-detection";
import { useInAppBrowserNotice } from "@/hooks/useInAppBrowserNotice";
import { cn } from "@/lib/utils";
import { AuthLegalNotice } from "@/components/auth/AuthLegalNotice";
import { InAppBrowserNotice } from "@/components/auth/InAppBrowserNotice";
import { AuthStatusPill } from "@/components/auth/AuthStatusPill";
import { V3_BODY, V3_FINE_PRINT_BASE, V3_HEADING, V3_LINK, V3_TEXT_BUTTON } from "@/components/auth/auth-v3-styles";
import { AgentAuthLink } from "@/components/agent-auth/AgentAuthLink";
import { useSigninRecovery } from "./useSigninRecovery";
import { signinPillNotice } from "./signin-errors";

// Shared loading shell: the Suspense fallback (searchParams boundary) and the in-flight
// silent-recovery state render the same minimal screen, so users never see it change shape.
function AuthLoading() {
  return (
    <AuthLayout>
      <div className="text-left">
        <h1 className={V3_HEADING}>
          Welcome back
        </h1>
        <p className={V3_BODY}>Loading...</p>
      </div>
    </AuthLayout>
  );
}

function SignInForm() {
  const [showMagicLink, setShowMagicLink] = useState(false);
  const [linkSent, setLinkSent] = useState(false);
  const inAppInfo = useInAppBrowserNotice();
  const { isAndroid } = useCapacitor();
  const searchParams = useSearchParams();
  const { csrfToken, refreshToken } = useAuthCSRF();
  const inviteToken = searchParams.get('invite') ?? undefined;

  // Logged-out /dashboard requests reach this page via a middleware REWRITE (see
  // resolveSigninNext), so the deep link lives in the browser path, not in `next=`.
  // Read post-mount: window is browser-only.
  const [browserPath, setBrowserPath] = useState<string | null>(null);
  useEffect(() => {
    setBrowserPath(`${window.location.pathname}${window.location.search}${window.location.hash}`);
  }, []);

  const nextPath = resolveSigninNext({ paramNext: searchParams.get('next'), browserPath });

  // Silent session recovery: before showing the form, try to heal the session (live cookie
  // → redirect; expired cookie + device token → refresh → redirect). This restores the
  // recovery the 2026-07-07 middleware change defeated. See ./signin-recovery.ts.
  //
  // Gate on `browserPath` being resolved: under a middleware rewrite the deep link lives in
  // the browser URL (read post-mount above), so `nextPath` is undefined on the first render.
  // Starting recovery before then would redirect a recovered user to the default dashboard
  // instead of the page they originally opened.
  const { recovering } = useSigninRecovery(nextPath, browserPath !== null);
  useDesktopReturn(nextPath, recovering);

  const {
    handleGoogleSignIn,
    handleAppleSignIn,
    isGoogleLoading,
    isAppleLoading,
    isWaitingForExternalAuth,
    waitingProvider,
    cancelExternalAuth,
  } = useOAuthSignIn({
    ...(inviteToken && { inviteToken }),
    ...(nextPath && { returnUrl: nextPath }),
  });
  const onPrem = isOnPrem();
  // Error and notice params show as a status pill.
  const pill = signinPillNotice(searchParams);
  const agentLink = <AgentAuthLink mode="signin" {...(nextPath && { nextPath })} />;

  useEffect(() => {
    if (searchParams.get("newAccount")) {
      toast.info(
        "Your account was created successfully! Please sign in to continue."
      );
    }
  }, [searchParams]);

  // A genuine in-app browser cannot complete Google's web OAuth, so open the
  // magic-link form for it. The Capacitor shell never reports in-app (native
  // Google works there), so this leaves the app's sign-in screen alone.
  useEffect(() => {
    if (inAppInfo.isInApp) setShowMagicLink(true);
  }, [inAppInfo.isInApp]);

  // While silent recovery is in flight, show a minimal loading state rather than the form,
  // so a user who is about to be auto-redirected never sees the form flash.
  if (recovering) {
    return <AuthLoading />;
  }

  // On-prem: passkey + magic link sign-in (no OAuth)
  if (onPrem) {
    return (
      <AuthLayout>
        {pill && <AuthStatusPill tone={pill.tone}>{pill.text}</AuthStatusPill>}
        <motion.div
          className="mb-[22px] text-left"
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
        >
          <h1 className={V3_HEADING}>
            Welcome back
          </h1>
          <p className={V3_BODY}>
            Sign in to your workspace.
          </p>
        </motion.div>

        {csrfToken && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.2, duration: 0.3 }}
          >
            <PasskeyLoginButton
              csrfToken={csrfToken}
              refreshToken={refreshToken}
              {...(nextPath && { nextPath })}
              {...(inviteToken && { inviteToken })}
            />
          </motion.div>
        )}

        {/* On-prem has no outbound email and no self-registration, so magic-link
            sign-in can't be delivered. Passkeys are the only credential; a new
            user's first passkey is enrolled from a one-time admin-issued setup
            link (see the admin user-creation flow). */}
        <p className={cn(V3_BODY, "mb-3 mt-4")}>
          No passkey yet? Ask your administrator for a one-time setup link.
        </p>
        {agentLink}
      </AuthLayout>
    );
  }

  const browserName = getPreferredBrowserName() ?? 'your browser';
  const appLabel = inAppInfo.appName ?? 'this app';

  const inAppAlert = inAppInfo.isInApp ? (
    <InAppBrowserNotice appLabel={appLabel} browserName={browserName} />
  ) : null;

  // Once a link is sent, "Check your email" takes the whole card (board C-Auth-CheckEmail).
  const checkEmailOnly = linkSent;

  // Google One Tap comes last, so the heading leads.
  const oneTap = (
    <GoogleOneTap
      autoSelect={false}
      cancelOnTapOutside={true}
      context="signin"
      {...(inviteToken && { inviteToken })}
    />
  );

  return (
    <AuthLayout>
      {!checkEmailOnly && (
        <>
          {pill && <AuthStatusPill tone={pill.tone}>{pill.text}</AuthStatusPill>}

          {/* Heading */}
          <motion.div
            className="mb-[22px] text-left"
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4 }}
          >
            <h1 className={V3_HEADING}>
              Welcome back
            </h1>
            <p className={V3_BODY}>
              Sign in to your workspace.
            </p>
            {inAppAlert}
          </motion.div>

          {/* Passkey login */}
          {csrfToken && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.2, duration: 0.3 }}
            >
              <PasskeyLoginButton
                csrfToken={csrfToken}
                refreshToken={refreshToken}
                {...(nextPath && { nextPath })}
                {...(inviteToken && { inviteToken })}
              />
            </motion.div>
          )}

          <AuthDivider />

          {/* OAuth buttons */}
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
                disabled={isGoogleLoading || isAppleLoading}
                isGoogleLoading={isGoogleLoading}
                isAppleLoading={isAppleLoading}
              />
            </motion.div>
          )}
        </>
      )}

      {/* Magic link toggle */}
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 0.45, duration: 0.3 }}
      >
        {showMagicLink ? (
          <div className={cn(!checkEmailOnly && "mt-5")}>
            <MagicLinkForm
              onSentChange={setLinkSent}
              {...(nextPath && { nextPath })}
              {...(inviteToken && { inviteToken })}
            />
          </div>
        ) : null}
        {!checkEmailOnly && (
          <div className="mt-4 flex flex-wrap items-center gap-x-4 empty:hidden">
            {!showMagicLink && (
              <button type="button" className={V3_TEXT_BUTTON} onClick={() => setShowMagicLink(true)}>
                Email me a sign-in link
              </button>
            )}
            {agentLink}
          </div>
        )}
        {/* The Android app has no Apple button (see OAuthButtons). Magic links find the account
            by email whatever provider created it, so they are the way in for someone who signed
            up with Apple. The app registers no https intent-filter yet (apps/android/README.md),
            so the link signs in the browser, not the app; the copy must keep saying so. */}
        {isAndroid && !checkEmailOnly && (
          <p className={cn(V3_FINE_PRINT_BASE, "mt-3")}>
            Signed up with Apple? An email link to the same address signs you in to your account in your browser.
          </p>
        )}
      </motion.div>

      {!checkEmailOnly && (
        <>
          <AuthLegalNotice />

          {/* Footer */}
          <motion.div
            className="mt-[22px] text-left"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.55, duration: 0.3 }}
          >
            <p className="text-[13px] text-muted-foreground">
              New to PageSpace?{" "}
              <Link
                href={nextPath ? `/auth/signup?next=${encodeURIComponent(nextPath)}` : '/auth/signup'}
                className={V3_LINK}
              >
                Create a workspace
              </Link>
            </p>
          </motion.div>
        </>
      )}

      {!checkEmailOnly && <div className="mt-5 empty:hidden">{oneTap}</div>}
    </AuthLayout>
  );
}

export default function SignIn() {
  return (
    <Suspense fallback={<AuthLoading />}>
      <SignInForm />
    </Suspense>
  );
}
