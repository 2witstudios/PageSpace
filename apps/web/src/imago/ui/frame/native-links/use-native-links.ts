'use client';

import { useEffect } from 'react';
import { useRouter } from '@/imago/routing/navigation';
import { isNativeApp } from '@/imago/retained/lib/capacitor-bridge';
import { openExternalUrl } from '@/imago/retained/lib/navigation/app-navigation';
import { nativeLinkAction } from './native-links';

/**
 * In the native app, keeps every new-tab link on the page out of Safari:
 * imago screens route in place, other same-origin pages load in this WebView,
 * other sites open in the in-app browser (nativeLinkAction). Listens on the
 * document in the bubble phase, so a link whose own handler already routed it
 * (classic's surfaces do) arrives with its default prevented and is left alone.
 * Does nothing in a plain browser.
 */
export function useNativeLinks(): void {
  const router = useRouter();
  useEffect(() => {
    if (!isNativeApp()) return;
    const onClick = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const action = nativeLinkAction(
        {
          href: anchor.href,
          target: anchor.target,
          defaultPrevented: event.defaultPrevented,
          button: event.button,
          modified: event.metaKey || event.ctrlKey || event.shiftKey || event.altKey,
        },
        window.location.origin,
      );
      if (action.kind === 'ignore') return;
      event.preventDefault();
      if (action.kind === 'route') router.push(action.path);
      else if (action.kind === 'document') window.location.assign(action.url);
      else void openExternalUrl(action.url);
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [router]);
}
