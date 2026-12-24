import type { BrowserContext } from '@playwright/test';
// Public package export, not a reach into packages/lib/src: `@pagespace/lib` exposes
// `./consent`, and it resolves to the same built module the app under test consumes.
import {
  CONSENT_COOKIE_NAME,
  defaultConsentState,
  rejectNonEssential,
  serializeConsentState,
} from '@pagespace/lib/consent';

/**
 * Pre-record a cookie-consent decision so the banner never renders.
 *
 * This is REQUIRED for any spec that clicks the composer, not a cosmetic nicety: the banner
 * is `fixed inset-x-0 bottom-0 z-[100]` (CookieBanner.tsx) and therefore sits directly on top
 * of the chat input. Playwright refuses to click an element another node will receive the
 * pointer event for, so `chat-send` never becomes actionable and the click waits out the
 * entire test timeout — surfacing as an inscrutable hung click rather than "a banner is in
 * the way".
 *
 * The decision is BUILT by the app's own `rejectNonEssential` and serialized by its own
 * `serializeConsentState`, rather than hand-rolling the state literal. That is deliberate: it
 * makes "only necessary is granted, exactly as a rejecting user gets" and "the shape matches
 * what the app writes" properties the code enforces, instead of claims a comment asserts and
 * a schema change silently breaks. `serializeConsentState` also stamps `CONSENT_VERSION` and
 * normalizes the categories, so this cookie cannot drift from the parser's gate.
 *
 * The single `encodeURIComponent` mirrors `buildConsentCookieString` (`cookie-utils.ts:39`);
 * `readCookieValue` decodes exactly once, so double-encoding here would fail the parse.
 *
 * What this does NOT buy: if a version bump changes what the categories MEAN, it flows
 * silently through and the banner stays suppressed. Re-check by hand when the semantics move.
 */
export function consentCookie(url: URL): Parameters<BrowserContext['addCookies']>[0][number] {
  const decided = rejectNonEssential(defaultConsentState(), new Date(0).toISOString());
  return {
    name: CONSENT_COOKIE_NAME,
    value: encodeURIComponent(serializeConsentState(decided)),
    domain: url.hostname,
    path: '/',
    httpOnly: false,
    secure: url.protocol === 'https:',
    sameSite: 'Lax',
  };
}
