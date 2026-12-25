import { isSafeNextPath, SIGNIN_NEXT_ALLOWED_PREFIXES } from './url-utils';

const isAllowed = (path: string | null | undefined): boolean =>
  isSafeNextPath({ path, allowedPrefixes: SIGNIN_NEXT_ALLOWED_PREFIXES });

/**
 * Drops a `next` query param from a path, keeping everything else.
 *
 * The browser path is only consulted when the `next` on it was already rejected, so
 * carrying that rejected value along would just make the reconstructed path fail
 * validation in turn — costing the user the deep link *and* the rest of their query.
 * Mirrors what buildSigninUrl does server-side in middleware.ts.
 */
function stripNextParam(path: string): string {
  try {
    const url = new URL(path, 'https://pagespace.invalid');
    if (url.hostname !== 'pagespace.invalid') return path; // off-origin: let validation reject it
    url.searchParams.delete('next');
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return path;
  }
}

/**
 * Resolves where signin should return the user after a successful sign-in.
 *
 * Two ways in, because there are two ways to reach the signin page:
 *
 * - A redirect to `/auth/signin?next=…` — the normal web flow. A valid `paramNext` wins.
 * - A middleware *rewrite* at `/dashboard/…` — how the iOS shell reaches signin without
 *   being punted to Safari (see middleware.ts). The browser URL stays on the dashboard
 *   deep link, and `useSearchParams` reads the browser URL, so the `next=` on the rewrite
 *   destination is invisible to the client. The path the page is sitting on IS the deep
 *   link, so `browserPath` carries it instead.
 *
 * An *invalid* `paramNext` must not shadow the fallback: under a rewrite the browser URL
 * can carry a junk `?next=` of its own (which middleware already rejected), and treating
 * its mere presence as authoritative would throw away a perfectly good deep link.
 *
 * Anything outside the signin surface's allowlist is dropped from either source, which is
 * also what makes the fallback inert on a real /auth/signin URL: '/auth/signin' is not an
 * allowed next target, so the normal web flow is unchanged.
 *
 * HYDRATION. `nextPath` reaches the DOM (it is rendered into the signup link's href), so
 * server and client must agree on the first render. They do, because middleware puts
 * `next=` on the *redirect* only, never on the rewrite:
 *
 * - Redirect flow — server renders `/auth/signin?next=X` and the browser is on that same
 *   URL, so `paramNext` is X in both. Agreement, and the SSR href is already correct.
 * - Rewrite flow — the rewrite destination carries no query, so the server sees no param;
 *   the browser is on `/dashboard/…`, which has none either. Both render `undefined`. The
 *   deep link then arrives from `browserPath` on the render after mount, which is why
 *   `browserPath` is the only input that may not be read during SSR.
 */
export function resolveSigninNext(input: {
  paramNext: string | null | undefined;
  browserPath: string | null | undefined;
}): string | undefined {
  const { paramNext, browserPath } = input;

  if (paramNext && isAllowed(paramNext)) return paramNext;
  if (!browserPath) return undefined;

  const fallback = stripNextParam(browserPath);

  return isAllowed(fallback) ? fallback : undefined;
}

const SIGNIN_PATH = '/auth/signin';

/** The `next` already on a path, if it is same-origin. */
function nextParamOf(path: string): string | null {
  try {
    const url = new URL(path, 'https://pagespace.invalid');
    if (url.hostname !== 'pagespace.invalid') return null;
    return url.searchParams.get('next');
  } catch {
    return null;
  }
}

/**
 * The signin route to send a user to when their session dies under them, preserving where
 * they were so signin can put them back.
 *
 * Unlike the logged-out cold start, an expiry mid-session never passes through middleware
 * as a page request — the client notices the dead token and routes away on its own — so
 * nothing else gets the chance to attach `next=`. Without this the user is dropped on the
 * default dashboard afterwards, having lost their place.
 *
 * Runs the current path back through `resolveSigninNext`, which makes it idempotent: iOS
 * dispatches `auth:expired` on every foreground-after-5min (auth-fetch.ts, unguarded), so
 * a user already parked on `/auth/signin?next=X` will hit this again — and must keep X
 * rather than have it stripped out from under them. The destination is validated against
 * the same allowlist as every other `next=`, so an unusable one (or signin itself, which
 * would be a self-referential loop) degrades to a bare signin.
 */
export function buildSigninRoute(currentPath: string | null | undefined): string {
  if (!currentPath) return SIGNIN_PATH;

  const next = resolveSigninNext({
    paramNext: nextParamOf(currentPath),
    browserPath: currentPath,
  });

  return next ? `${SIGNIN_PATH}?next=${encodeURIComponent(next)}` : SIGNIN_PATH;
}

let signingOut = false;
let hasLeft = false;
let signOuts = 0;

const forgetIfRestored = (event: PageTransitionEvent): void => {
  if (event.persisted) signingOut = false;
};

/**
 * Call when the person chooses to sign out, before the session is ended. Ending it makes the open
 * screen ask for sign-in too, and that must not bring the next sign-in back here.
 */
export const leaveWithoutReturn = (): void => {
  signingOut = true;
  hasLeft = false;
  signOuts += 1;
  // Back can show the page left behind, kept whole by the browser: it is not signing out any more.
  if (typeof window !== 'undefined') window.addEventListener?.('pageshow', forgetIfRestored);
};

/** Call once that sign-out has cleaned up and sent the page to sign-in. */
export const leftForSignin = (): void => {
  hasLeft = true;
};

/**
 * How many sign-outs the person has started on this page. For work that ends by keeping a credential:
 * when this has changed since it began, the person has left that session, and nothing is kept.
 */
export const signOutsStarted = (): number => signOuts;

/** Whether the person chose to sign out, and the page is still here. */
export const isSigningOut = (): boolean => signingOut;

/**
 * Whether that sign-out is still cleaning up: it takes the page to sign-in itself, so nothing else
 * should. Over once it has, as the person can still be here, having chosen to stay with unsaved text.
 */
export const isCleaningUpSignOut = (): boolean => signingOut && !hasLeft;

/** The sign-in form is up, so that sign-out is over. For the ways out that don't load a page. */
export const arrivedAtSignin = (): void => {
  signingOut = false;
};

/** `buildSigninRoute` from the screen the browser is on: plain once the person has chosen to sign out. */
export const signinRouteFromHere = (): string =>
  signingOut ? SIGNIN_PATH : buildSigninRoute(`${window.location.pathname}${window.location.search}`);
