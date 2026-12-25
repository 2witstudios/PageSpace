import { imagoPathAt, movedAddress } from '@pagespace/lib/imago/imago-routes';

/**
 * Resolving a universal link the shell handed us into an in-app route.
 *
 * The AASA at `apps/marketing/public/.well-known/apple-app-site-association`
 * decides which URLs ever reach this code. Keep the two in step: claiming a
 * path Apple sends us that this resolver returns `null` for means the link
 * stops working in Safari and does nothing in the app instead — strictly worse
 * than never claiming it.
 *
 * Deliberately an allowlist, not a general "navigate to whatever path arrived".
 * The URL is external input, and a universal link can name any path on the
 * host.
 *
 * The one resolver for both handlers: the standalone pages' (components/DeepLinkHandler) and
 * Imago's (imago/lib/native/deep-links). deep-links.test.ts holds the AASA to it.
 */

/** How long the launch link and its `appUrlOpen` event count as one tap. */
export const DUPLICATE_LINK_MS = 2000;

/** The one host the entitlement claims (`applinks:pagespace.ai`). */
const CLAIMED_HOST = 'pagespace.ai';

/**
 * Invite tokens are a single opaque path segment — see
 * `apps/web/src/app/(standalone)/invite/[token]/page.tsx`, whose params are `{ token }`.
 * A token with a slash in it is not a token we issued.
 */
const INVITE_PATH = /^\/invite\/([^/]+)\/?$/;

/**
 * A magic link requested from the app — see
 * `apps/web/src/app/(standalone)/auth/magic-link/[token]/page.tsx`. Same shape as an
 * invite: one opaque segment. The page also reads `?next=`, so that one query
 * param is carried through (the server re-validates it against its allowlist).
 */
const MAGIC_LINK_PATH = /^\/auth\/magic-link\/([^/]+)\/?$/;

/** A share link: `apps/web/src/app/(standalone)/s/[token]/page.tsx`. One opaque segment, as above. */
const SHARE_PATH = /^\/s\/([^/]+)\/?$/;

export type DeepLinkTarget =
  /** A page outside Imago that answers signed-out visitors: invite, magic link, share link. */
  | { kind: 'route'; path: string }
  /** One of Imago's screens, by its browser address. Signed out, it redirects to sign-in and back. */
  | { kind: 'screen'; path: string }
  /** Claimed but not routable here. Hand back to the browser so it completes. */
  | { kind: 'external'; url: string };

/**
 * `null` means "not ours" — the caller should ignore it rather than guess.
 *
 * Note what is *not* handled: the `pagespace://auth-exchange` custom scheme.
 * `/api/auth/desktop/exchange` redeems its code with no PKCE binding, so
 * whichever app receives the code can take a session; routing it from here
 * would extend that surface. That binding is a prerequisite, tracked
 * separately, and until it exists this resolver ignores the scheme entirely.
 */
export function resolveDeepLink(rawUrl: string): DeepLinkTarget | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' || url.hostname !== CLAIMED_HOST) return null;

  const invite = INVITE_PATH.exec(url.pathname);
  if (invite) {
    // Re-encode: the token came off the wire and goes back into a path.
    // `decodeURIComponent` throws URIError on a malformed escape (`/invite/%`),
    // and this runs during listener setup — an escaping throw would abort it and
    // leave the app with no warm-start listener for the rest of the session.
    try {
      return { kind: 'route', path: `/invite/${encodeURIComponent(decodeURIComponent(invite[1]))}` };
    } catch {
      // Not a token we could have issued. Let the browser render the error.
      return { kind: 'external', url: url.toString() };
    }
  }

  const magicLink = MAGIC_LINK_PATH.exec(url.pathname);
  if (magicLink) {
    try {
      const token = encodeURIComponent(decodeURIComponent(magicLink[1]));
      const next = url.searchParams.get('next');
      const query = next ? `?next=${encodeURIComponent(next)}` : '';
      return { kind: 'route', path: `/auth/magic-link/${token}${query}` };
    } catch {
      return { kind: 'external', url: url.toString() };
    }
  }

  const share = SHARE_PATH.exec(url.pathname);
  if (share) {
    try {
      return { kind: 'route', path: `/s/${encodeURIComponent(decodeURIComponent(share[1]))}` };
    } catch {
      return { kind: 'external', url: url.toString() };
    }
  }

  // An address Imago has moved (/dashboard, /settings, /imago) goes straight to where it is now.
  const moved = movedAddress(url.pathname, url.search);
  if (moved !== null) return { kind: 'screen', path: `${moved}${url.hash}` };
  if (imagoPathAt(url.pathname) !== null) {
    return { kind: 'screen', path: `${url.pathname}${url.search}${url.hash}` };
  }

  // On the claimed host but not a route we know. Never swallow it — a link the
  // app cannot complete must still complete somewhere.
  return { kind: 'external', url: url.toString() };
}
