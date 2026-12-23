'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from '@/imago/routing/navigation';
import { INVITE_ERROR_PARAM, inviteErrorMessage } from '@/lib/auth/invite-error';
import { bannerActionClass } from './banner-slot.render';
import { bannerPriority, type Banner } from './banner-registry';

/**
 * Why an invite could not be used, for someone who has just signed in with one. The reason is taken
 * off the address once read, so a reload or a copied link doesn't repeat it.
 */
export function useInviteFailedBanner(): Banner | null {
  const code = useSearchParams()?.get(INVITE_ERROR_PARAM) ?? null;
  const [message, setMessage] = useState(() => inviteErrorMessage(code));

  useEffect(() => {
    if (code === null) return;
    const known = inviteErrorMessage(code);
    if (known !== null) setMessage(known);
    const address = new URL(window.location.href);
    address.searchParams.delete(INVITE_ERROR_PARAM);
    window.history.replaceState(window.history.state, '', address);
  }, [code]);

  if (message === null) return null;
  return {
    id: 'inviteFailed',
    priority: bannerPriority.inviteFailed,
    tone: 'warning',
    message,
    actions: (
      <button type="button" className={bannerActionClass} onClick={() => setMessage(null)}>
        Dismiss
      </button>
    ),
  };
}
