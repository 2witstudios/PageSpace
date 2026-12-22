import { isElectron } from '@/lib/utils/utils';

type LandingRouter = { readonly push: (href: string) => void; readonly replace: (href: string) => void };
type LandingLocation = {
  readonly href: string;
  readonly assign: (url: string) => void;
  readonly replace: (url: string) => void;
};
type LandingHistory = { readonly state: unknown; readonly replaceState: (data: unknown, unused: string, url: string) => void };
type LandingStorage = {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
};

/** Where the address moves before a forced load: any document other than the destination. */
const STEP_OFF_PATH = '/auth/signin';
export const LANDING_ATTEMPT_KEY = 'ps_land_attempt';
/** A marker older than this belongs to an earlier landing, not to a loop. */
export const LANDING_ATTEMPT_TTL_MS = 60_000;

const withoutFragment = (url: URL): string => url.href.slice(0, url.href.length - url.hash.length);

/**
 * A destination with a #fragment on the current document is a same-document navigation:
 * assign/replace only scroll, so no request reaches the server (sign-in recovery on a deep
 * link, or the emailed step-up link `/dashboard?reauthenticate=1#step_up_token=…`).
 */
const isSameDocument = (destination: string, current: string): boolean => {
  const target = new URL(destination, current);
  return target.hash !== '' && withoutFragment(target) === withoutFragment(new URL(current));
};

export type LandSignedInOptions = {
  readonly router: LandingRouter;
  /** `replace` (the default) leaves no history entry for the page being left. */
  readonly history?: 'push' | 'replace';
  /** The Electron desktop app. Defaults to detecting it. */
  readonly desktopShell?: boolean;
  readonly location?: LandingLocation;
  readonly windowHistory?: LandingHistory;
  /** Holds the one-shot marker. `null` means no storage: the router fallback is used. */
  readonly storage?: LandingStorage | null;
  readonly now?: () => number;
};

const sessionStorageOrNull = (): LandingStorage | null => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

type LandingAttempt = { readonly href: string; readonly at: number };

const isLandingAttempt = (value: unknown): value is LandingAttempt =>
  typeof value === 'object' && value !== null &&
  typeof (value as { href?: unknown }).href === 'string' &&
  typeof (value as { at?: unknown }).at === 'number';

/**
 * Claim the one forced load for `href`. False when it was already spent within the TTL (the
 * load came back to the same document, so another would loop) or there is nowhere to record it.
 */
const claimForcedLoad = (storage: LandingStorage | null, href: string, now: number): boolean => {
  if (!storage) return false;
  try {
    const raw = storage.getItem(LANDING_ATTEMPT_KEY);
    const previous: unknown = raw ? JSON.parse(raw) : null;
    if (isLandingAttempt(previous) && previous.href === href && now - previous.at < LANDING_ATTEMPT_TTL_MS) {
      storage.removeItem(LANDING_ATTEMPT_KEY);
      return false;
    }
    storage.setItem(LANDING_ATTEMPT_KEY, JSON.stringify({ href, at: now }));
    return true;
  } catch {
    return false;
  }
};

/**
 * Leave a sign-in or edge page for a signed-in destination (usually /dashboard…).
 *
 * In a browser and in the iOS and Android shells this is a full page load, so web's
 * middleware sees a document request and can forward /dashboard to Imago (IMX-1.1, IMX-1.3):
 * it cannot see an App Router soft navigation as one, because Next strips the RSC header
 * before middleware runs. It is also the only way to reach /imago itself, which is another
 * Next app this router has no routes for. The shells keep the load in their WebView because
 * `allowNavigation` lists pagespace.ai (apps/ios and apps/android capacitor.config.ts).
 * The desktop app keeps the router: it stays on classic until IMX-2.1.
 */
export function landSignedIn(destination: string, options: LandSignedInOptions): void {
  const history = options.history ?? 'replace';
  if (options.desktopShell ?? isElectron()) {
    if (history === 'push') options.router.push(destination);
    else options.router.replace(destination);
    return;
  }
  const location = options.location ?? window.location;
  if (isSameDocument(destination, location.href)) {
    // Fragment-free: a loop always returns to the same document, and the fragment can hold
    // a step-up grant (`#step_up_token=…`) that must not linger in storage.
    const href = withoutFragment(new URL(destination, location.href));
    const storage = options.storage === undefined ? sessionStorageOrNull() : options.storage;
    const now = (options.now ?? Date.now)();
    if (!claimForcedLoad(storage, href, now)) {
      // The forced load already came back here (or can't be guarded): the router makes a
      // same-origin server request, which carries the session, and cannot loop.
      if (history === 'push') options.router.push(destination);
      else options.router.replace(destination);
      return;
    }
    // Step the address off the destination so location.replace is a cross-document load.
    // Not reload(): Firefox keeps a reload of a page opened by a cross-site click cross-site,
    // so a SameSite=Strict session cookie never arrives and recovery reloads forever.
    const windowHistory = options.windowHistory ?? window.history;
    windowHistory.replaceState(windowHistory.state, '', STEP_OFF_PATH);
    location.replace(destination);
    return;
  }
  if (history === 'push') location.assign(destination);
  else location.replace(destination);
}
