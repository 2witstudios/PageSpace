type Navigate = (path: string) => void;

// NOT named `navigator`: that would shadow the DOM global inside this module.
let routerNavigate: Navigate | null = null;

/**
 * Registers Next's client router so non-React modules can navigate through it.
 * Called once from useAuth().
 */
export function setAppNavigator(navigate: Navigate): void {
  routerNavigate = navigate;
}

/**
 * Navigates to an in-app route from code without React context, through the router useAuth()
 * registered (`@/imago/retained-adapters/navigation`).
 *
 * That router routes on the client, except for `/auth/*`, which it loads as a new page with
 * `window.location.replace`. The iOS shell keeps such a load in its WebView because
 * `allowNavigation` (apps/ios/capacitor.config.ts) lists `pagespace.ai`; a host missing from
 * that list opens in Safari instead. Leave external URLs (Stripe, OAuth providers, deep links)
 * on `window.location`.
 *
 * The `window.location` fallback is a backstop, not the expected path: useAuth()
 * registers the `auth:expired` listener and this navigator in the same hook, so the
 * only caller can never fire without a router registered.
 */
export function navigateInApp(path: string): void {
  if (routerNavigate) {
    routerNavigate(path);
    return;
  }

  if (typeof window !== 'undefined') {
    window.location.assign(path);
  }
}
