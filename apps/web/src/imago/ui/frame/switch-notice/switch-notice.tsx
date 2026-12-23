'use client';

import { useState } from 'react';
import useSWR from 'swr';
import { isNativeApp } from '@/imago/retained/lib/capacitor-bridge';
import { useApiClient } from '@/imago/api/swr-provider';
import { SWITCH_NOTICE, showsNotice } from './switch-notice-model';
import { renderSwitchNotice } from './switch-notice.render';

/**
 * The one-time "new PageSpace" card (IMX-1.8), mounted once by the shell. The
 * server decides (users.switchNoticeDismissedAt), so a dismissal holds on every
 * device; while loading, or after a failed read, nothing shows.
 */
export function SwitchNotice() {
  const client = useApiClient();
  // Held here, not only in the cache: a re-read (a reconnect) after a dismissal
  // the server never recorded would otherwise bring the card back mid-visit.
  const [dismissed, setDismissed] = useState(false);
  const { data, mutate } = useSWR<unknown>(SWITCH_NOTICE, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });
  if (dismissed || !showsNotice(data)) return null;

  const dismiss = (): void => {
    // Hidden at once: waiting on the network to close one's own card would feel broken.
    setDismissed(true);
    void mutate({ show: false }, { revalidate: false });
    // A failed write only means the card may return on a later visit.
    client.apiFetch(SWITCH_NOTICE, { method: 'POST' }).catch(() => {});
  };

  return renderSwitchNotice({ onDismiss: dismiss, links: !isNativeApp() });
}
