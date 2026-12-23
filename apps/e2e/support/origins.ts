/**
 * The run's two origins. One production build is served twice: as it ships, where /dashboard
 * redirects to Imago, and with E2E_SERVE_CLASSIC, where classic still answers. Classic's
 * specs run on the second until classic is deleted (IMX-4.3), which deletes it too.
 *
 * Both are the same host on different ports, and cookies ignore ports: a browser signed in on one
 * is signed in on the other.
 */
export const IMAGO_ORIGIN =
  process.env.E2E_BASE_URL ?? process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3000';

/** Unset, everything runs against the one server at IMAGO_ORIGIN. */
export const CLASSIC_ORIGIN = process.env.E2E_CLASSIC_BASE_URL ?? IMAGO_ORIGIN;

/**
 * The specs that start on Imago's server; every other spec is classic's. 43 and 44 compare both
 * UIs and open their classic browsers on CLASSIC_ORIGIN themselves, as one test in 36 does.
 */
export const IMAGO_SPECS = /(imago|43-chat-page-presentation|44-chat-input-alignment|45-personal-billing|46-v3-edge-flows)[^/]*\.spec\.ts$/;
