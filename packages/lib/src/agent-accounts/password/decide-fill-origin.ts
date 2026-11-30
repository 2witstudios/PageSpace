/**
 * `decideFillOrigin` — may the browser type this login into the page it is on
 * right now? (slice 4; threat model §5 "vault-rule fill", spike R5). Pure.
 *
 * The browser worker asks before EVERY field it fills and before it submits,
 * with the page's CURRENT top-level URL — not the URL the agent navigated to —
 * so a redirect between the username step and the password step (or a page
 * that navigates itself away mid-fill) is refused at the field it would have
 * reached:
 *
 * - the page must be `https:` and its canonical origin (`canonicalOriginOf`,
 *   the one origin rule) one of the account's PLANE-stored `allowedOrigins`;
 * - the first field is typed only on the APPROVED origin (the one the person
 *   approved this login for); later steps may continue on any of the
 *   account's origins (a sign-in that moves from `example.com` to
 *   `login.example.com`, both pinned);
 * - the form the password would be submitted with must post to one of the
 *   allowed origins too: a form on an allowed page whose `action` points
 *   elsewhere would hand the password to that elsewhere on submit.
 */
import type { CanonicalOrigin } from '../canonical-request';
import { canonicalOriginOf } from '../normalize-origin';

export type FillStep = 'first' | 'later';

export type FillOriginRefusal = 'page_origin_not_allowed' | 'page_origin_not_approved' | 'form_target_not_allowed';

export type FillOriginVerdict = { readonly fill: true; readonly origin: CanonicalOrigin } | { readonly fill: false; readonly reason: FillOriginRefusal };

const originOf = (raw: string, base?: string): CanonicalOrigin | null => {
  let url: URL;
  try {
    url = base === undefined ? new URL(raw) : new URL(raw, base);
  } catch {
    return null;
  }
  const verdict = canonicalOriginOf(url);
  return verdict.ok ? verdict.origin : null;
};

export function decideFillOrigin({
  pageUrl,
  formAction,
  approvedOrigin,
  allowedOrigins,
  step,
}: {
  /** The page's top-level URL at this moment. */
  readonly pageUrl: string;
  /** The `action` attribute of the form the field belongs to; null when there is no form or no attribute. */
  readonly formAction: string | null;
  readonly approvedOrigin: string;
  readonly allowedOrigins: readonly string[];
  readonly step: FillStep;
}): FillOriginVerdict {
  const origin = originOf(pageUrl);
  if (origin === null || !allowedOrigins.includes(origin)) return { fill: false, reason: 'page_origin_not_allowed' };
  if (step === 'first' && origin !== approvedOrigin) return { fill: false, reason: 'page_origin_not_approved' };
  if (formAction !== null && formAction.trim() !== '') {
    const target = originOf(formAction.trim(), pageUrl);
    if (target === null || !allowedOrigins.includes(target)) return { fill: false, reason: 'form_target_not_allowed' };
  }
  return { fill: true, origin };
}
