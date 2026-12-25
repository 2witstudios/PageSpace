'use client';

import { useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { deepLinkKey, deepLinkStorage, markDeepLinkHandled, wasDeepLinkHandled } from '@pagespace/lib/imago/handled-deep-links';
import { isCapacitorApp } from '@/lib/capacitor-bridge';
import { DUPLICATE_LINK_MS, resolveDeepLink } from '@/lib/navigation/deep-links';
import { openExternalUrl } from '@/lib/navigation/app-navigation';

/**
 * Routes universal links into the app.
 *
 * Both halves are required and they are not interchangeable:
 *
 * - **Cold start** — the shell launches, loads its start page (Imago, which sends a
 *   signed-out person here to sign in), and the link is only recoverable from
 *   `App.getLaunchUrl()`. Imago's root layout has its own DeepLinkHandler.
 * - **Warm start** — the app is already running. `Bridge.onNewIntent` (Android)
 *   and the iOS equivalent only *notify plugins*; neither calls `loadUrl`. So
 *   without a listener the WebView simply stays where it was and nothing at all
 *   happens.
 *
 * The invite, magic-link and share pages go through the router: they share this root
 * layout, so it is a soft transition with no page load. Imago's screens have their own
 * root layout, so the page navigates there.
 */
export function DeepLinkHandler() {
  const router = useRouter();
  const pathname = usePathname();

  // A link counts as opened once its page is reached, not when the navigation starts:
  // sign-in recovery or a lost connection can cut that short, and the next document must
  // then try again. Declared first, so it runs before the launch link is read below.
  useEffect(() => {
    if (!pathname || !isCapacitorApp()) return;
    const target = resolveDeepLink(`https://pagespace.ai${pathname}`);
    if (target?.kind === 'route') markDeepLinkHandled(deepLinkStorage(), deepLinkKey(target));
  }, [pathname]);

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
      // A link that launches the app can surface through both paths. Acting
      // twice would push a duplicate history entry, so the first one wins.
      // Only for a moment: the same link tapped again later must open again.
      const now = Date.now();
      if (lastHandled?.url === url && now - lastHandled.at < DUPLICATE_LINK_MS) return;
      lastHandled = { url, at: now };
      const target = resolveDeepLink(url);
      if (!target) return;
      if (target.kind === 'screen') {
        const { pathname: here, search } = window.location;
        // Sign-in, or /dashboard where the released app shows it in place. Loading the screen
        // from here would cut short the page's own session recovery, so it becomes where
        // signing in leads. Not recorded: if recovery had already picked home, Imago opens it.
        const inPlace = here === '/dashboard' || here.startsWith('/dashboard/');
        if (inPlace || here === '/auth/signin') {
          const params = new URLSearchParams(inPlace ? '' : search);
          if (params.get('next') === target.path) return;
          params.set('next', target.path);
          router.replace(`/auth/signin?${params}`);
          return;
        }
        // Recorded now: a screen that sends them to sign-in must not be loaded again from there.
        markDeepLinkHandled(deepLinkStorage(), deepLinkKey(target));
        window.location.assign(target.path);
        return;
      }
      if (target.kind === 'route') {
        router.push(target.path);
        return;
      }
      // Claimed by the app but not routable here. Handing it to the browser
      // keeps a half-configured AASA from turning a working link into a dead
      // one.
      void openInBrowser(target.url);
    };

    const setup = async () => {
      try {
        const { App } = await import('@capacitor/app');
        if (!mounted) return;

        // Listener first: an `appUrlOpen` that fires while `getLaunchUrl()` is
        // still pending would otherwise land with nothing listening and be lost.
        const listener = await App.addListener('appUrlOpen', ({ url }) => handle(url));
        if (!mounted) {
          listener.remove();
          return;
        }
        cleanup = () => listener.remove();

        // Cold start: the launch URL is already spent by the time we mount, so
        // it is only recoverable here — the listener never sees it.
        const launch = await App.getLaunchUrl();
        // It keeps answering with the same link in every later document.
        const target = launch?.url ? resolveDeepLink(launch.url) : null;
        if (target && wasDeepLinkHandled(deepLinkStorage(), deepLinkKey(target))) return;
        handle(launch?.url);
      } catch {
        // Plugin unavailable — expected on web, and never fatal.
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
