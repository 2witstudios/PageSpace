/**
 * The typed operations a browser session accepts — the WHOLE agent surface.
 *
 * Codex's Phase-5 rewrite and S3 R4 fix the shape: navigate, click, type,
 * read (accessibility tree), screenshot and tabs. Nothing else exists as a
 * variant, so there is no way to phrase a raw CDP call, a script evaluation,
 * a cookie or storage read, an extension install or a download through this
 * type — adding one is a change to this union that every `Record` keyed on
 * it fails to typecheck without.
 *
 * Elements are addressed by the `ref` an accessibility snapshot printed
 * (`[ref=e12]`), never by a CSS selector or a script: a selector language is
 * a query language over the DOM, and the agent gets no DOM.
 *
 * `login` (slice 4) is the one operation the agent cannot phrase: it carries a
 * website login SEALED by the credential plane to a one-time key this worker
 * made (`fill-key`), which the web server relays without being able to read.
 * The worker opens it, types it only on a page of the account's sites, and
 * returns which fields it filled — never the login.
 */
import { MAX_SESSION_SEALED_CHARS } from '@pagespace/lib/agent-accounts/password/session-seal';
import type { SealedFill } from '@pagespace/lib/agent-accounts/password/fill-seal';

export const BROWSER_OPERATION_KINDS = ['navigate', 'click', 'type', 'read', 'screenshot', 'tabs', 'login', 'restore'] as const;
export type BrowserOperationKind = (typeof BROWSER_OPERATION_KINDS)[number];

export type TabAction =
  | { readonly action: 'list' }
  | { readonly action: 'open'; readonly url: string }
  | { readonly action: 'select'; readonly tabId: string }
  | { readonly action: 'close'; readonly tabId: string };

export type BrowserOperation =
  | { readonly kind: 'navigate'; readonly url: string }
  | { readonly kind: 'click'; readonly ref: string }
  | { readonly kind: 'type'; readonly ref: string; readonly text: string; readonly submit: boolean }
  | { readonly kind: 'read' }
  | { readonly kind: 'screenshot' }
  | ({ readonly kind: 'tabs' } & TabAction)
  | { readonly kind: 'login'; readonly fillId: string; readonly sealed: SealedFill }
  /** A saved sign-in (slice 4c), SEALED by the plane to a one-time key this worker issued: restored, never shown. */
  | { readonly kind: 'restore'; readonly fillId: string; readonly sealed: SealedFill };

/** Which parts of a login the worker typed. */
export type LoginFilled = { readonly username: boolean; readonly password: boolean; readonly totp: boolean };

export type PageSummary = {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
};

export type BrowserOperationResult =
  | { readonly kind: 'navigate'; readonly page: PageSummary }
  | { readonly kind: 'click'; readonly page: PageSummary }
  | { readonly kind: 'type'; readonly page: PageSummary }
  | { readonly kind: 'read'; readonly page: PageSummary; readonly snapshot: string; readonly truncated: boolean }
  | {
      readonly kind: 'screenshot';
      readonly page: PageSummary;
      readonly image: { readonly mediaType: 'image/jpeg'; readonly base64: string };
      /** Every field, editable region and frame painted over, because this browser has typed a login. */
      readonly masked: boolean;
    }
  | { readonly kind: 'tabs'; readonly tabs: readonly PageSummary[]; readonly activeTabId: string | null }
  | {
      readonly kind: 'login';
      readonly page: PageSummary;
      readonly filled: LoginFilled;
      /**
       * Positive evidence the site signed the browser in (slice 4c): its cookies or storage changed during the login AND
       * the page it settled on asks for no password or code. Only such a sign-in may be saved.
       */
      readonly authenticated?: boolean;
      /** This sign-in's id in this browser (set by the worker when `authenticated`): a capture names the one it saves. */
      readonly signInId?: string;
    }
  /** The page a restored sign-in opened on — never what was restored. */
  | { readonly kind: 'restore'; readonly page: PageSummary; readonly signInId?: string };

/**
 * Why a session refused an operation. Every refusal is data the tool hands
 * back to the model; none is an exception.
 */
export const BROWSER_REFUSAL_REASONS = [
  'draining',
  'human-control',
  'hydrating',
  'navigation-denied',
  'element-not-found',
  'tab-not-found',
  'observation-suppressed',
  'operation-failed',
  'billing-denied',
  'unavailable',
  /** A login refused because the page (or its form) is not on one of the account's sites. */
  'origin-not-allowed',
  'login-form-not-found',
  /** A sealed login this worker cannot open: unknown or spent fill key, expired, or tampered. */
  'credential-unavailable',
  /** The browser was replaced before a login (it held as many logins as one browser may); nothing was typed. */
  'browser-reset',
  /** A saved sign-in was restored, but the site asked to sign in again: it no longer accepts it (slice 4c). */
  'signed-out',
] as const;
export type BrowserRefusalReason = (typeof BROWSER_REFUSAL_REASONS)[number];

export type BrowserControlResponse =
  | { readonly ok: true; readonly result: BrowserOperationResult }
  | { readonly ok: false; readonly refusal: { readonly reason: BrowserRefusalReason; readonly detail: string } };

/** Bounds a caller cannot exceed; `parseBrowserOperation` enforces them. */
export const BROWSER_OPERATION_LIMITS = Object.freeze({
  maxUrlLength: 2048,
  maxTextLength: 10_000,
  maxRefLength: 32,
  maxTabIdLength: 64,
  /** A sealed login's ciphertext, base64url; a real one is far smaller. */
  maxSealedChars: 16_384,
  /** A sealed saved sign-in's ciphertext (`MAX_SESSION_SEALED_CHARS`). */
  maxSealedSessionChars: MAX_SESSION_SEALED_CHARS,
});
