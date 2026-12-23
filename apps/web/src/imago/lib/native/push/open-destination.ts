import { isCapacitorApp } from '@/lib/capacitor-bridge';
import { openExternalUrl } from '@/lib/navigation/app-navigation';
import type { PushDestination } from './push-destination';

/**
 * Open where a notification leads: a screen in Imago's router, a page outside Imago by loading it.
 * Those pages belong to the marketing site. In the iOS and Android apps they would bring its
 * navigation, Pricing included, into the app (App Store 3.1.1), so there they open in the system
 * browser sheet without it, as MarketingLink opens them.
 */
export function openDestination(destination: PushDestination, router: { push: (href: string) => void }): void {
  if (destination.kind === 'route') return router.push(destination.href);
  if (!isCapacitorApp()) return window.location.assign(destination.href);
  const url = new URL(destination.href, window.location.origin);
  url.searchParams.set('embed', '1');
  void openExternalUrl(url.toString());
}
