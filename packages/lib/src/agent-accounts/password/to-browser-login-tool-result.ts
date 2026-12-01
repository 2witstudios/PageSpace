/**
 * `toBrowserLoginToolResult` — what the `browser_login` tool hands the model
 * (slice 4). Pure.
 *
 * Never the password, the TOTP code, the sealed login or the fill key. On
 * success: which site, the page the browser ended on (its URL and title, which
 * the worker already scrubbed of the login) and which fields it filled. On a
 * refusal: guidance the model can act on, with the approval card's data when a
 * person must approve the login.
 */
import type { ApprovalSubject } from '../canonical-request';
import type { RequestDigest } from '../grant';
import type { BrowserLoginResult } from '../account-authority-executor';
import type { SaveSessionResult, SessionRestoreResult } from '../saved-session-authority';

/** What the browser worker reported for the `login` operation, in the shape this module needs. */
export type BrowserLoginOutcome =
  | {
      readonly ok: true;
      readonly page: { readonly tabId: string; readonly url: string; readonly title: string };
      readonly filled: { readonly username: boolean; readonly password: boolean; readonly totp: boolean };
    }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

export type BrowserLoginToolResult =
  | {
      readonly ok: true;
      readonly accountId: string;
      readonly site: string;
      readonly page: { readonly tabId: string; readonly url: string; readonly title: string };
      readonly filled: { readonly username: boolean; readonly password: boolean; readonly totp: boolean };
      /** Signed in from a saved sign-in (slice 4c): nothing was typed. */
      readonly restored: boolean;
      /** Until when this sign-in is saved for the person (and reused instead of the password); null = not saved. */
      readonly signedInUntil: number | null;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly accountId: string;
      readonly error: 'approval_required';
      readonly message: string;
      readonly approval: { readonly accountId: string; readonly requestDigest: RequestDigest; readonly subject: ApprovalSubject; readonly stepUp: boolean };
    }
  | { readonly ok: false; readonly accountId: string; readonly error: string; readonly message: string };

const AUTHORITY_MESSAGES: Readonly<Record<string, string>> = {
  account_unavailable: 'No website login with that id is available to this agent in this conversation.',
  kind_not_supported: 'That account is not a website login; use http_request for API accounts and ssh_exec for SSH servers.',
  not_provisioned: 'This website login is not ready yet; ask the person who added it to check it.',
  destination_denied: 'That site is not one of this login’s sites. list_accounts shows which sites it works on.',
  request_refused: 'The site must be an https:// address with no path, like https://example.com.',
  class_never_always: 'Logging in always needs a person’s approval.',
  out_of_scope: 'This login is outside what this account is allowed to do.',
  refused: 'The credential service refused this login.',
  credential_unavailable: 'The credential service could not provide this login (it may have been revoked or changed). Ask the person to check the account.',
  browser_unavailable: 'The browser could not take a login right now (it may be starting, or a person may be controlling it). Try again shortly.',
  outcome_unrecorded: 'The login could not be recorded, so it was not used. Do not retry automatically; ask the person.',
  audit_unavailable: 'The login was not used because it could not be recorded first. You may try again later.',
  plane_unavailable: 'The credential service is unavailable; nothing was typed. You may try again later.',
};

const BROWSER_MESSAGES: Readonly<Record<string, string>> = {
  'origin-not-allowed': 'The login stopped: the browser is not on that site’s sign-in page, or the page moved to another site or would send the password elsewhere. Some fields may already be filled. browser_navigate to the sign-in page again before calling browser_login.',
  'browser-reset': 'To keep earlier logins private, the browser was started fresh and nothing was typed. browser_navigate to the sign-in page, then call browser_login again (the person will need to approve it again).',
  'login-form-not-found': 'No login form was found on the current page. Open the site’s sign-in page with browser_navigate (and browser_read to check it), then call browser_login again.',
  'credential-unavailable': 'The browser could not open the login it was given; nothing was typed. Try browser_login again.',
  'human-control': 'A person is controlling the browser; wait until they hand it back.',
  draining: 'A person is taking control of the browser.',
  hydrating: 'The browser is restarting after a person used it.',
  'observation-suppressed': 'A person took control of the browser during the login; its result was withheld.',
  'operation-failed': 'The login did not complete; the page may have changed. browser_read to see where the browser is.',
  unavailable: 'The browser is not available right now. Try again shortly.',
  'billing-denied': 'The browser could not be started for this account’s plan.',
};

const siteOf = (origin: string) => origin.replace(/^https:\/\//, '').replace(/:443$/, '');

const NOTHING_FILLED = { username: false, password: false, totp: false } as const;

/** What the browser worker reported for the `restore` operation. */
export type SessionRestoreOutcome = { readonly ok: true; readonly page: { readonly tabId: string; readonly url: string; readonly title: string } } | { readonly ok: false; readonly reason: string; readonly detail: string };

/** A saved sign-in reused (slice 4c) — or why not. `no_saved_session` never reaches here: the caller types the password instead. */
export function toSessionRestoreToolResult({ accountId, authority, browser }: { readonly accountId: string; readonly authority: Exclude<SessionRestoreResult, { readonly reason: 'no_saved_session' }>; readonly browser: SessionRestoreOutcome | null }): BrowserLoginToolResult {
  if (!authority.ok) {
    if (authority.reason === 'approval_required') {
      return {
        ok: false,
        accountId,
        error: 'approval_required',
        message:
          'This login has a saved sign-in for this person. A person must approve reusing it first (no password is typed). Ask them to approve it in the card shown, then call browser_login again with the same account and site. To sign in with the password instead, call browser_login with usePassword: true.',
        approval: { accountId: authority.sessionAccountId, requestDigest: authority.digest, subject: authority.subject, stepUp: authority.stepUp },
      };
    }
    return { ok: false, accountId, error: authority.reason, message: AUTHORITY_MESSAGES[authority.reason] ?? 'The saved sign-in was not used.' };
  }
  if (browser === null) return { ok: false, accountId, error: 'browser_unavailable', message: AUTHORITY_MESSAGES.browser_unavailable! };
  if (!browser.ok) return { ok: false, accountId, error: browser.reason, message: BROWSER_MESSAGES[browser.reason] ?? 'The saved sign-in could not be restored.' };
  return {
    ok: true,
    accountId,
    site: siteOf(authority.origin),
    page: browser.page,
    filled: NOTHING_FILLED,
    restored: true,
    signedInUntil: authority.signedInUntil,
    message:
      'The browser was signed in from a saved sign-in; nothing was typed and you never see it. Use browser_read to check you are signed in. If the site asks you to sign in again, call browser_login with usePassword: true.',
  };
}

export function toBrowserLoginToolResult({ accountId, authority, browser, saved = null }: { readonly accountId: string; readonly authority: BrowserLoginResult; readonly browser: BrowserLoginOutcome | null; readonly saved?: SaveSessionResult | null }): BrowserLoginToolResult {
  if (!authority.ok) {
    if (authority.reason === 'approval_required') {
      return {
        ok: false,
        accountId,
        error: 'approval_required',
        message: 'A person must approve this login first (it lets you act on the site as this account). Ask them to approve it in the card shown, then call browser_login again with the same account and site.',
        approval: { accountId, requestDigest: authority.digest, subject: authority.subject, stepUp: authority.stepUp },
      };
    }
    return { ok: false, accountId, error: authority.reason, message: AUTHORITY_MESSAGES[authority.reason] ?? 'The login was not used.' };
  }
  if (browser === null) return { ok: false, accountId, error: 'browser_unavailable', message: AUTHORITY_MESSAGES.browser_unavailable! };
  if (!browser.ok) return { ok: false, accountId, error: browser.reason, message: BROWSER_MESSAGES[browser.reason] ?? 'The login did not complete.' };
  return {
    ok: true,
    accountId,
    site: siteOf(authority.origin),
    page: browser.page,
    filled: browser.filled,
    restored: false,
    signedInUntil: saved !== null && saved.ok ? saved.expiresAt : null,
    message: 'The login form was filled and submitted. You never see the password. Use browser_read to check whether the site signed you in (it may ask for something else, such as a code sent by email).',
  };
}
