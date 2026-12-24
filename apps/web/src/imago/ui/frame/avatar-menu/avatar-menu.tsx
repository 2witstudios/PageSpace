'use client';

import { useState } from 'react';
import useSWR from 'swr';
import { signOutOfBrowser } from '@/imago/lib/auth/browser-sign-out';
import { FeedbackDialog } from '@/imago/retained/components/shared/FeedbackDialog';
import { ThemeSwitcher } from '../../components/theme-switcher/theme-switcher';
import { TextSizeSwitcher } from '../../components/text-size-switcher/text-size-switcher';
import { useCreditBalance } from '@/imago/retained/hooks/useCreditBalance';
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';
import { useFirstConversation } from '../../onboarding/first-conversation/use-first-conversation';
import { dispatch, transactions } from '../../store/transactions';
import { useViewportTier } from '../viewport/use-viewport-tier';
import { useDisclosure } from '../disclosure/use-disclosure';
import { useVerifyEmail } from '../banners/verify-email-banner';
import { creditsCardOf } from './avatar-menu-model';
import { renderAvatarMenu } from './avatar-menu.render';
import { ME, profileFrom } from './profile';

/**
 * The avatar menu, bound to the viewer's profile, the credit balance, the page's theme, the
 * feedback dialog, the verify-email action and web's logout.
 * `active`: the account is open, so the avatar carries the spine's ring.
 * `drawer`: the phone drawer's footer, which opens this same menu upwards.
 */
export function AvatarMenu({ active = false, drawer = false }: { readonly active?: boolean; readonly drawer?: boolean } = {}) {
  const narrow = useViewportTier() === 'narrow';
  const { data } = useSWR<unknown>(ME);
  // The live balance: /api/credits once, then each authoritative credits:updated push applied
  // in place (and a refetch when the tab is shown again), so the card follows every turn.
  const { balance } = useCreditBalance();
  const { showPurchases, showBilling } = useBillingVisibility();
  const { open, setOpen, ref } = useDisclosure();
  const [signingOut, setSigningOut] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const { resend } = useVerifyEmail();
  const { state: firstConversation } = useFirstConversation();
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
        // Settings is the account's nav, so at the narrow tier it arrives showing, as a rail item's list does.
        onSettings: narrow ? () => dispatch(transactions.expandSection, 'account') : undefined,
        theme: <ThemeSwitcher />,
        textSize: <TextSizeSwitcher />,
        onSignOut,
        signingOut,
        credits: creditsCardOf(balance),
        // An AI agent cannot pay, claimed or not: the server refuses its purchases.
        canBuyCredits: showPurchases,
        stripeBilling: showBilling && profile.agent === null,
        onShowAround: firstConversation.status === 'open' || firstConversation.status === 'done'
          ? () => {
              if (drawer) dispatch(transactions.closePhoneDrawer, undefined);
              dispatch(transactions.startTour, {});
            }
          : undefined,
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
