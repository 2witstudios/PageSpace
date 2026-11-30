/**
 * A website login as the canonical request both the authority and the plane
 * digest (slice 4; ADR 0005 §10f). Pure.
 *
 * Logging in is ONE operation, `privilege/browser.login`: the agent asks the
 * browser to sign in to one of the account's sites, and from then on it acts
 * on that site as the account. That is a grant of standing access, so it is
 * `privilege` — never coverable by a standing policy (`ALWAYS_ALLOWED_BY_CLASS`),
 * and every login needs the person's approval with a step-up.
 *
 * The request is channel `browser-worker`, method `fill`, the login ORIGIN
 * (one of the account's pinned origins), path `/`, and a body that is the
 * canonical JSON of `{ origin, human, agentPageId, conversationId }`. The digest
 * a person approves therefore names the exact site AND the run it is for: an
 * approval given in one conversation (or for one agent, or by one person)
 * cannot sign in another. Nothing about the browser session or its sealing key
 * is in it, so the identical login asked again in that conversation after the
 * approval digests the same.
 */
import type { CanonicalOrigin, CanonicalRequest } from '../canonical-request';
import type { HashBytes, OperationRef } from '../grant';
import { canonicalJson } from '../canonical-json';
import { normalizeOrigin } from '../normalize-origin';

export const BROWSER_LOGIN_OPERATION: OperationRef = { class: 'privilege', name: 'browser.login' };

/** Who a login is for: the acting person, the agent page (null = global assistant) and the conversation. */
export type BrowserLoginRun = { readonly human: string; readonly agentPageId: string | null; readonly conversationId: string };

/** The exact bytes the digest covers. */
export function browserLoginBody({ origin, run }: { readonly origin: CanonicalOrigin; readonly run: BrowserLoginRun }): Uint8Array {
  return new TextEncoder().encode(canonicalJson({ origin, human: run.human, agentPageId: run.agentPageId, conversationId: run.conversationId }));
}

export type BrowserLoginVerdict = { readonly ok: true; readonly canonical: CanonicalRequest } | { readonly ok: false; readonly reason: 'origin_invalid' | 'origin_not_allowed' };

/**
 * `origin` is what the agent asked for (any spelling of an https origin, `https://example.com` or with
 * `:443`); `allowedOrigins` are the account's — the PLANE's stored ones on the plane side.
 */
export function canonicalizeBrowserLogin({ origin, allowedOrigins, run, sha256 }: { readonly origin: string; readonly allowedOrigins: readonly string[]; readonly run: BrowserLoginRun; readonly sha256: HashBytes }): BrowserLoginVerdict {
  const verdict = normalizeOrigin({ raw: origin });
  if (!verdict.ok) return { ok: false, reason: 'origin_invalid' };
  if (!allowedOrigins.includes(verdict.origin)) return { ok: false, reason: 'origin_not_allowed' };
  return {
    ok: true,
    canonical: {
      channel: 'browser-worker',
      method: 'fill',
      origin: verdict.origin,
      path: '/',
      query: [],
      headers: [],
      bodySha256: sha256(browserLoginBody({ origin: verdict.origin, run })),
      resources: [],
      operation: BROWSER_LOGIN_OPERATION,
    },
  };
}
