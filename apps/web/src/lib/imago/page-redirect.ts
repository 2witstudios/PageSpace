import { CLASSIC_HOME_PATH, IMAGO_HOME_PATH, movedAddress } from '@pagespace/lib/imago/imago-routes';
// Edge-safe leaf: consumed by middleware.ts. Imports only other edge-safe leaves.

/** Where the emailed step-up link lands: an edge page, so it never passes through a UI. */
export const REAUTHENTICATE_PATH = '/auth/reauthenticate';

export type PageRequest = {
  readonly pathname: string;
  /** The raw query string, with its leading `?` (or empty). */
  readonly search: string;
  readonly method: string;
  /**
   * Signed out at /dashboard, where sign-in renders in place: the page iOS builds from before
   * IMX-2.2 open on. A redirect there leaves the app for Safari and a black screen, so the
   * address may only move once they are signed in.
   */
  readonly signsInHere: boolean;
};

export type PageRedirect = {
  /** A path on this origin. */
  readonly location: string;
  /** The address has moved for good, as opposed to an answer that may change. */
  readonly permanent: boolean;
  /**
   * A browser may keep the answer, and never asks again. Not under /dashboard, where the same
   * address renders sign-in once signed out (`signsInHere`), nor under /orgs, which is in use: an
   * address with no page there today can have one tomorrow.
   */
  readonly cacheable: boolean;
};

const isUnder = (root: string, pathname: string): boolean => pathname === root || pathname.startsWith(`${root}/`);

/**
 * Where a page request belongs, or null to serve it where it is (IMX-4.1, IMX-4.5). Pure: the
 * middleware gathers the inputs and applies the answer.
 *
 * Any GET counts, not just a page load, because a soft navigation arrives as a plain fetch
 * (Next strips the RSC header before middleware sees it) and the router follows the redirect.
 */
export function pageRedirect(req: PageRequest): PageRedirect | null {
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;
  if (req.signsInHere) return null;
  // The marketing site answers `/` where there is one, so it is never Imago's for good.
  if (req.pathname === '/') return { location: `${IMAGO_HOME_PATH}${req.search}`, permanent: false, cacheable: false };
  // Links built by a tab opened before REAUTHENTICATE_PATH existed. The browser carries the
  // #step_up_token fragment across the redirect.
  if (req.pathname === '/dashboard' && new URLSearchParams(req.search).get('reauthenticate') === '1') {
    return { location: REAUTHENTICATE_PATH, permanent: false, cacheable: false };
  }
  const location = movedAddress(req.pathname, req.search);
  if (location === null) return null;
  return { location, permanent: true, cacheable: !isUnder(CLASSIC_HOME_PATH, req.pathname) && !isUnder('/orgs', req.pathname) };
}
