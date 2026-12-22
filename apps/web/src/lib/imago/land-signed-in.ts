import { isCapacitorApp } from '@/lib/capacitor-bridge';
import { isElectron } from '@/lib/utils/utils';

type LandingRouter = { readonly push: (href: string) => void; readonly replace: (href: string) => void };
type LandingLocation = { readonly assign: (url: string) => void; readonly replace: (url: string) => void };

export type LandSignedInOptions = {
  readonly router: LandingRouter;
  /** `replace` (the default) leaves no history entry for the page being left. */
  readonly history?: 'push' | 'replace';
  /** The Capacitor or desktop shell. Defaults to detecting it. */
  readonly nativeShell?: boolean;
  readonly location?: LandingLocation;
};

/**
 * Leave a sign-in or edge page for a signed-in destination (usually /dashboard…).
 *
 * In a browser this is a full page load, so web's middleware sees a document request and
 * can forward /dashboard to Imago (IMX-1.1, IMX-1.3): it cannot see an App Router soft
 * navigation as one, because Next strips the RSC header before middleware runs. The
 * Capacitor and desktop shells keep the router: they stay on classic in phase 1, and in the
 * Capacitor WebView a top-level load outside /dashboard blanks the screen (MagicLinkRedeem).
 */
export function landSignedIn(destination: string, options: LandSignedInOptions): void {
  const history = options.history ?? 'replace';
  const nativeShell = options.nativeShell ?? (isCapacitorApp() || isElectron());
  if (nativeShell) {
    if (history === 'push') options.router.push(destination);
    else options.router.replace(destination);
    return;
  }
  const location = options.location ?? window.location;
  if (history === 'push') location.assign(destination);
  else location.replace(destination);
}
