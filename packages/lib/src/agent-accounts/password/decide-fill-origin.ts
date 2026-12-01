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
 * - every place the field's form could submit to must be one of the allowed
 *   origins too: its `action` and each submit control's `formaction`,
 *   resolved against the document's base URL (`<base href>`) as a browser
 *   resolves them. A form on an allowed page that posts elsewhere would hand
 *   the password to that elsewhere on submit.
 */
import type { CanonicalOrigin } from '../canonical-request';
import { canonicalOriginOf } from '../normalize-origin';

export type FillStep = 'first' | 'later';

export type FillOriginRefusal = 'page_origin_not_allowed' | 'page_origin_not_approved' | 'form_target_not_allowed';

export type FillOriginVerdict = { readonly fill: true; readonly origin: CanonicalOrigin } | { readonly fill: false; readonly reason: FillOriginRefusal };

const parse = (raw: string, base?: string): URL | null => {
  try {
    return base === undefined ? new URL(raw) : new URL(raw, base);
  } catch {
    return null;
  }
};

const originOf = (url: URL | null): CanonicalOrigin | null => {
  if (url === null) return null;
  const verdict = canonicalOriginOf(url);
  return verdict.ok ? verdict.origin : null;
};

export function decideFillOrigin({
  pageUrl,
  baseHref,
  formTargets,
  approvedOrigin,
  allowedOrigins,
  step,
}: {
  /** The page's top-level URL at this moment. */
  readonly pageUrl: string;
  /** The document's `<base href>`, or null. */
  readonly baseHref: string | null;
  /** The field's form's `action` and its submit controls' `formaction`s, as written; `[]` with no form. */
  readonly formTargets: readonly string[];
  readonly approvedOrigin: string;
  readonly allowedOrigins: readonly string[];
  readonly step: FillStep;
}): FillOriginVerdict {
  const page = parse(pageUrl);
  const origin = originOf(page);
  if (page === null || origin === null || !allowedOrigins.includes(origin)) return { fill: false, reason: 'page_origin_not_allowed' };
  if (step === 'first' && origin !== approvedOrigin) return { fill: false, reason: 'page_origin_not_approved' };
  const base = baseHref === null || baseHref.trim() === '' ? page : parse(baseHref.trim(), page.href);
  for (const raw of formTargets) {
    // Only an EMPTY attribute submits to the document itself (checked above); anything else — whitespace included,
    // which the URL parser trims to '' — resolves against the base URL, as a browser resolves it.
    if (raw === '') continue;
    const target = base === null ? null : originOf(parse(raw, base.href));
    if (target === null || !allowedOrigins.includes(target)) return { fill: false, reason: 'form_target_not_allowed' };
  }
  return { fill: true, origin };
}
