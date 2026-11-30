import { describe, it } from 'vitest';
import { assert } from './riteway';
import { toBrowserLoginToolResult } from '../to-browser-login-tool-result';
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
});
