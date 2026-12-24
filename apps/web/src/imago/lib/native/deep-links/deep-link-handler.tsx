'use client';

import { useEffect } from 'react';
import { deepLinkKey, deepLinkStorage, markDeepLinkHandled, wasDeepLinkHandled } from '@pagespace/lib/imago/handled-deep-links';
import { isCapacitorApp } from '@/lib/capacitor-bridge';
import { openExternalUrl } from '@/lib/navigation/app-navigation';
import { DUPLICATE_LINK_MS, resolveDeepLink } from '@/lib/navigation/deep-links';
import { useRouter } from '@/imago/routing/navigation';
import { imagoHref } from '@/imago/retained-adapters/navigation';

/**
 * Classic's DeepLinkHandler for Imago: routes a universal link the iOS app was opened with.
 *
 * - **Cold start**: the link is only recoverable from `App.getLaunchUrl()`.
 * - **Warm start**: the shell only notifies plugins (`appUrlOpen`); nothing loads the URL.
 *
 * Imago's own screens open through its router. The invite, magic-link and share pages are
 * classic's, outside Imago, so its router cannot reach them: the page navigates there instead,
 * as the bell does for a classic destination. The app's `server.allowNavigation` names
 * pagespace.ai, so the WebView keeps the navigation rather than handing it to Safari
 * (apps/ios/capacitor.config.ts). Web's handler records the link once that page is reached, so
 * an interrupted load is retried by the next document.
 */
export function DeepLinkHandler() {
  const router = useRouter();

  useEffect(() => {
    if (!isCapacitorApp()) return;

    let mounted = true;
    let cleanup: (() => void) | undefined;
    let lastHandled: { url: string; at: number } | undefined;

    const openInBrowser = async (url: string) => {
      await openExternalUrl(url);
      // Only now: a page that goes away before the browser opens leaves the link to the next.
      markDeepLinkHandled(deepLinkStorage(), url);
    };

    const handle = (url: string | undefined | null) => {
      if (!mounted || !url) return;
      // A link that launches the app can surface through both paths: the first one wins.
      // Only for a moment: the same link tapped again later must open again.
      const now = Date.now();
      if (lastHandled?.url === url && now - lastHandled.at < DUPLICATE_LINK_MS) return;
      lastHandled = { url, at: now };
      const target = resolveDeepLink(url);
      if (!target) return;
      if (target.kind === 'screen') {
        // Recorded now: a screen may redirect (to sign-in, or /p/<page> to its drive), so
        // arrival can't be told from the address, and the next document must not reopen it.
        markDeepLinkHandled(deepLinkStorage(), deepLinkKey(target));
        router.push(imagoHref(target.path));
        return;
      }
      if (target.kind === 'route') {
        window.location.assign(target.path);
        return;
      }
      // Claimed by the app but not routable here: the browser completes it.
      void openInBrowser(target.url);
    };

    const setup = async () => {
      try {
        const { App } = await import('@capacitor/app');
        if (!mounted) return;
        // Listener first: an appUrlOpen while getLaunchUrl() is pending would otherwise be lost.
        const listener = await App.addListener('appUrlOpen', ({ url }) => handle(url));
        if (!mounted) {
          void listener.remove();
          return;
        }
        cleanup = () => void listener.remove();
        const launch = await App.getLaunchUrl();
        // It keeps answering with the same link in every later document.
        const target = launch?.url ? resolveDeepLink(launch.url) : null;
        if (target && wasDeepLinkHandled(deepLinkStorage(), deepLinkKey(target))) return;
        // Sign-in already led here.
        if (target?.kind === 'screen' && deepLinkKey(target) === window.location.pathname) {
          markDeepLinkHandled(deepLinkStorage(), deepLinkKey(target));
          return;
        }
        handle(launch?.url);
      } catch {
        // Plugin unavailable: expected on the web, and never fatal.
      }
    };

    void setup();

    return () => {
      mounted = false;
      cleanup?.();
    };
  }, [router]);

  return null;
}
