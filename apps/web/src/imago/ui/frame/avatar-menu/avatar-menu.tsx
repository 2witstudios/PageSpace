'use client';

import { useState } from 'react';
import useSWR from 'swr';
import { signOutOfBrowser } from '@/imago/lib/auth/browser-sign-out';
import { FeedbackDialog } from '@/imago/retained/components/shared/FeedbackDialog';
import { ThemeSwitcher } from '../../components/theme-switcher/theme-switcher';
import { TextSizeSwitcher } from '../../components/text-size-switcher/text-size-switcher';
import { useCreditBalance } from '@/imago/retained/hooks/useCreditBalance';
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';
import { useDisclosure } from '../disclosure/use-disclosure';
import { useVerifyEmail } from '../banners/verify-email-banner';
import { creditsCardOf } from './avatar-menu-model';
import { renderAvatarMenu } from './avatar-menu.render';

/** apps/web's profile route (apps/web/src/app/api/auth/me/route.ts). */
export const ME = '/api/auth/me';

export type Profile = {
  readonly name: string | null;
  readonly email: string | null;
  readonly image: string | null;
  /**
   * A person's email is unverified and the server can send them the email that verifies it. False
   * until the profile loads, for an AI agent (it has no inbox), and where no email can be sent.
   */
  readonly mustVerifyEmail: boolean;
  /** Set for an AI agent account: whether a human has claimed it, and so pays for its AI usage. */
  readonly agent: { readonly claimed: boolean } | null;
};

/**
 * The name, email, picture, verification state and agent status from /api/auth/me. The route already drops
 * external pictures; anything but a same-origin path is dropped here too, so the avatar never
 * loads from another origin.
 */
export const profileFrom = (body: unknown): Profile => {
  if (typeof body !== 'object' || body === null) return { name: null, email: null, image: null, mustVerifyEmail: false, agent: null };
  const { name, email, image, emailVerified, canSendVerificationEmail, accountType, agent } = body as {
    readonly name?: unknown;
    readonly email?: unknown;
    readonly image?: unknown;
    readonly emailVerified?: unknown;
    readonly canSendVerificationEmail?: unknown;
    readonly accountType?: unknown;
    readonly agent?: { readonly ownerUserId?: unknown } | null;
  };
  const isAgent = accountType === 'agent';
  return {
    name: typeof name === 'string' && name.trim() !== '' ? name : null,
    email: typeof email === 'string' && email.trim() !== '' ? email : null,
    image: typeof image === 'string' && image.startsWith('/') && !image.startsWith('//') ? image : null,
    // The route sends when the email was verified, or null while it is not.
    mustVerifyEmail: !isAgent && emailVerified === null && canSendVerificationEmail === true,
    agent: isAgent ? { claimed: typeof agent?.ownerUserId === 'string' } : null,
  };
};

/**
 * The avatar menu, bound to the viewer's profile, the credit balance, the page's theme, the
 * feedback dialog, the verify-email action and web's logout.
 * `active`: the account is open, so the avatar carries the spine's ring.
 * `drawer`: the phone drawer's footer, which opens this same menu upwards.
 */
export function AvatarMenu({ active = false, drawer = false }: { readonly active?: boolean; readonly drawer?: boolean } = {}) {
  const { data } = useSWR<unknown>(ME);
  // The live balance: /api/credits once, then each authoritative credits:updated push applied
  // in place (and a refetch when the tab is shown again), so the card follows every turn.
  const { balance } = useCreditBalance();
  const { showPurchases, showBilling } = useBillingVisibility();
  const { open, setOpen, ref } = useDisclosure();
  const [signingOut, setSigningOut] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const { resend } = useVerifyEmail();
  const profile = profileFrom(data);

  const onSignOut = () => {
    setSigningOut(true);
    void signOutOfBrowser();
  };

  return (
    <>
      {renderAvatarMenu({
        name: profile.name,
        email: profile.email,
        image: profile.image,
        open,
        onToggle: setOpen,
        onPick: () => setOpen(false),
        theme: <ThemeSwitcher />,
        textSize: <TextSizeSwitcher />,
        onSignOut,
        signingOut,
        credits: creditsCardOf(balance),
        // An AI agent cannot pay, claimed or not: the server refuses its purchases.
        canBuyCredits: showPurchases && profile.agent === null,
        stripeBilling: showBilling && profile.agent === null,
        onFeedback: () => setFeedbackOpen(true),
        verifyEmail: profile.mustVerifyEmail ? { onVerify: () => { setOpen(false); void resend(); } } : null,
        detailsRef: ref,
        active,
        drawer,
      })}
      <FeedbackDialog isOpen={feedbackOpen} onClose={() => setFeedbackOpen(false)} />
    </>
  );
}
