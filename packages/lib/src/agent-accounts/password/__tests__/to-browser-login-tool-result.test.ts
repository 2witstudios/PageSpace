import { describe, it } from 'vitest';
import { assert } from './riteway';
import { toSessionRestoreToolResult, toBrowserLoginToolResult } from '../to-browser-login-tool-result';
import type { BrowserLoginResult } from '../../account-authority-executor';
import type { RequestDigest } from '../../grant';
import type { CanonicalOrigin } from '../../canonical-request';

const PASSWORD = 'hunter2-canary-pw';
const sealed = { v: 1 as const, epk: 'e'.repeat(43), iv: 'iv', ct: `ct-${PASSWORD}`, tag: 'tag' };
const granted: BrowserLoginResult = { ok: true, sealed, fillId: 'fill-id-0000000000000', expiresAt: 1, origin: 'https://shop.example:443' };

describe('toBrowserLoginToolResult', () => {
  it('given a sealed login the browser filled, should report the site, the page and the fields — never the sealed blob or the fill key', () => {
    const result = toBrowserLoginToolResult({ accountId: 'acct', authority: granted, browser: { ok: true, page: { tabId: 'tab-1', url: 'https://shop.example/account', title: 'Your account' }, filled: { username: true, password: true, totp: false } } });
    const text = JSON.stringify(result);
    assert({
      given: 'a filled login',
      should: 'carry no sealed material, fill id or password',
      actual: { ok: result.ok, site: result.ok && result.site, leaks: [PASSWORD, 'fill-id-0000000000000', sealed.epk].filter((value) => text.includes(value)) },
      expected: { ok: true, site: 'shop.example', leaks: [] },
    });
  });

  it('given an approval to ask for, should carry the card data and tell the model to retry the same login', () => {
    const subject = { headline: 'Log in to shop.example as agent', origin: 'https://shop.example:443' as CanonicalOrigin, operation: { class: 'privilege' as const, name: 'browser.login' }, path: '/', query: [], headerNames: [], resources: [], bodySha256: 'x', bodyBytes: 0, login: { site: 'shop.example', username: 'agent' } };
    const result = toBrowserLoginToolResult({ accountId: 'acct', authority: { ok: false, reason: 'approval_required', digest: 'd' as RequestDigest, subject, stepUp: true }, browser: null });
    assert({
      given: 'approval_required',
      should: 'return the approval with step-up',
      actual: result.ok === false && 'approval' in result ? result.approval : null,
      expected: { accountId: 'acct', requestDigest: 'd', subject, stepUp: true },
    });
  });

  it('given the browser refusing the page, should explain how to recover', () => {
    const result = toBrowserLoginToolResult({ accountId: 'acct', authority: granted, browser: { ok: false, reason: 'origin-not-allowed', detail: 'The page is on https://evil.example' } });
    assert({
      given: 'a refusal for the page origin',
      should: 'name it and point at browser_navigate',
      actual: result.ok === false ? [result.error, result.message.includes('browser_navigate'), result.message.includes('nothing was typed')] : null,
      expected: ['origin-not-allowed', true, false],
    });
  });

  it('given a password login that was saved, should say until when; given one not saved, null', () => {
    const page = { tabId: 't1', url: 'https://shop.example/home', title: 'Home' };
    const browser = { ok: true as const, page, filled: { username: true, password: true, totp: false } };
    const saved = toBrowserLoginToolResult({ accountId: 'acct', authority: granted, browser, saved: { ok: true, sessionAccountId: 'sess', expiresAt: 42 } });
    const notSaved = toBrowserLoginToolResult({ accountId: 'acct', authority: granted, browser, saved: { ok: false, reason: 'not_saved' } });
    assert({ given: 'a saved and an unsaved login', should: 'report 42 and null, not restored', actual: [saved, notSaved].map((r) => (r.ok ? [r.restored, r.signedInUntil] : r.error)), expected: [[false, 42], [false, null]] });
  });

  it('given a restored saved sign-in, should report the page and that nothing was typed — never the session or the sealed blob', () => {
    const sealedSession = { v: 1 as const, epk: 'E'.repeat(43), iv: 'I'.repeat(16), ct: 'session-ciphertext', tag: 'T'.repeat(22) };
    const result = toSessionRestoreToolResult({
      accountId: 'acct',
      authority: { ok: true, sealed: sealedSession, fillId: 'fill-id-0000000000000', expiresAt: 1, origin: 'https://shop.example:443', sessionAccountId: 'sess_row', signedInUntil: 99 },
      browser: { ok: true, page: { tabId: 't1', url: 'https://shop.example/account', title: 'Account' } },
    });
    const text = JSON.stringify(result);
    assert({
      given: 'a restore the browser completed',
      should: 'say restored, until 99, nothing filled, and carry no sealed material, fill id or session row',
      actual: { shape: result.ok ? [result.restored, result.signedInUntil, result.filled, result.site] : result.error, leaks: ['session-ciphertext', 'fill-id-0000000000000', 'sess_row'].filter((value) => text.includes(value)) },
      expected: { shape: [true, 99, { username: false, password: false, totp: false }, 'shop.example'], leaks: [] },
    });
  });

  it('given a restore to approve, should point the card at the saved sign-in (no passkey) and offer the password path', () => {
    const subject = { headline: 'Use the saved sign-in to shop.example', origin: 'https://shop.example:443' as CanonicalOrigin, operation: { class: 'write' as const, name: 'browser.session.restore' }, path: '/', query: [], headerNames: [], resources: [], bodySha256: 'x', bodyBytes: 0, login: { site: 'shop.example', username: null, saved: true } };
    const result = toSessionRestoreToolResult({ accountId: 'acct', authority: { ok: false, reason: 'approval_required', digest: 'd' as RequestDigest, subject, stepUp: false, sessionAccountId: 'sess_row' }, browser: null });
    assert({
      given: 'approval_required for a restore',
      should: 'carry the session row as the account to approve, without step-up, and mention usePassword',
      actual: result.ok === false && 'approval' in result ? [result.approval.accountId, result.approval.stepUp, result.message.includes('usePassword: true')] : null,
      expected: ['sess_row', false, true],
    });
  });
});
