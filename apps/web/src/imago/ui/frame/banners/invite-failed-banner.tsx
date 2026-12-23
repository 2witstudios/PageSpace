'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { useSearchParams } from '@/imago/routing/navigation';
import { INVITE_ERROR_PARAM, inviteErrorMessage } from '@/lib/auth/invite-error';
import { bannerActionClass, renderBannerSlot } from './banner-slot.render';
import { bannerPriority, type Banner } from './banner-registry';

// Kept outside the component: the shell starts as desktop and becomes a phone once it knows its
// size, which mounts the banner again after the reason has left the address.
let shown: string | null = null;
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};
const show = (message: string | null): void => {
  shown = message;
  listeners.forEach((notify) => notify());
};
const getShown = (): string | null => shown;
const nothingOnServer = (): null => null;

/**
 * Why an invite could not be used, for someone who has just signed in with one. The reason is taken
 * off the address once read, so a reload or a copied link doesn't repeat it.
 */
export function useInviteFailedBanner(): Banner | null {
  const code = useSearchParams()?.get(INVITE_ERROR_PARAM) ?? null;
  const message = useSyncExternalStore(subscribe, getShown, nothingOnServer);

  useEffect(() => {
    if (code === null) return;
    const known = inviteErrorMessage(code);
    if (known !== null) show(known);
    // After this commit's effects: on a page load this one runs before Next's router has taken over
    // history.replaceState, and the browser's own would wipe the router's state and break Back.
    const tidy = setTimeout(() => {
      const address = new URL(window.location.href);
      address.searchParams.delete(INVITE_ERROR_PARAM);
      // Null, not history.state: Next skips its own state, and useSearchParams would keep the reason.
      window.history.replaceState(null, '', address);
    });
    return () => clearTimeout(tidy);
  }, [code]);

  if (message === null) return null;
  return {
    id: 'inviteFailed',
    priority: bannerPriority.inviteFailed,
    tone: 'warning',
    message,
    actions: (
      <button type="button" className={bannerActionClass} onClick={() => show(null)}>
        Dismiss
      </button>
    ),
  };
}

/** Phones have no AppBanner. An invite is often opened on one, so the shell shows this there alone. */
export function PhoneInviteFailedBanner() {
  return renderBannerSlot(useInviteFailedBanner());
}
