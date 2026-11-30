import { describe, it, expect } from 'vitest';

// Threat model §5 rows "Human-typed password / MFA" and "TOTP secret", Λ3, spike R5 (frame origin checked at
// the moment of use). Slice 4: the browser worker types a website login only on a page whose CURRENT top-level
// origin is one of the account's plane-stored sites, re-checked before every field and before submitting, and
// nothing the agent receives afterwards carries the password or the code. These rows drive the pure decisions
// the worker calls; packages/browser-worker/src/__tests__/browser-login.integration.test.ts drives the same
// rows through a real Chromium.

import { decideFillOrigin } from '../../password/decide-fill-origin';
import { fillKnownValues, redactFillSecrets } from '../../password/redact-fill-secrets';
import { toBrowserLoginToolResult } from '../../password/to-browser-login-tool-result';

const SITES = ['https://shop.example:443'];
const PASSWORD = 'pw-canary-7f3a9c2e';
const CODE = '839201';

describe('adversarial: browser-login-fill', () => {
  it('given a fill on a page outside the account’s sites (a lookalike host, another port, plain http), should refuse every one', () => {
    const pages = ['https://shop.example.evil.net/login', 'https://shop.example:8443/login', 'http://shop.example/login', 'https://xn--shp-mna.example/login'];
    expect(pages.map((pageUrl) => decideFillOrigin({ pageUrl, baseHref: null, formTargets: [], approvedOrigin: SITES[0]!, allowedOrigins: SITES, step: 'first' }).fill)).toEqual([false, false, false, false]);
  });

  it('given a cross-origin redirect after the username step, should refuse to type the password on the page it lands on', () => {
    expect(decideFillOrigin({ pageUrl: 'https://idp.evil.net/password', baseHref: null, formTargets: [], approvedOrigin: SITES[0]!, allowedOrigins: SITES, step: 'later' })).toEqual({ fill: false, reason: 'page_origin_not_allowed' });
  });

  it('given an allowed page with an injected form that posts elsewhere, should refuse (the password would be submitted to that elsewhere)', () => {
    expect(decideFillOrigin({ pageUrl: 'https://shop.example/login', baseHref: null, formTargets: ['//collector.evil.net/x'], approvedOrigin: SITES[0]!, allowedOrigins: SITES, step: 'first' })).toEqual({ fill: false, reason: 'form_target_not_allowed' });
  });

  it('given a page that reflects the filled password and code into the URL, title and text, should release none of it to the agent', () => {
    const observation = {
      ok: true,
      result: { kind: 'read', page: { tabId: 'tab-1', url: `https://shop.example/login?p=${encodeURIComponent(PASSWORD)}&code=${CODE}`, title: `Hi ${PASSWORD}` }, snapshot: `- text: ${PASSWORD} ${CODE}`, truncated: false },
    };
    const released = JSON.stringify(redactFillSecrets({ value: observation, knownValues: fillKnownValues({ password: PASSWORD, totpCodes: [CODE] }) }).value);
    expect([released.includes(PASSWORD), released.includes(encodeURIComponent(PASSWORD)), released.includes(CODE)]).toEqual([false, false, false]);
  });

  it('given a completed login, should hand the model a tool result without the sealed login, its key or the password', () => {
    const sealed = { v: 1 as const, epk: 'E'.repeat(43), iv: 'IVIVIV', ct: `CT${PASSWORD}`, tag: 'TAGTAG' };
    const result = JSON.stringify(
      toBrowserLoginToolResult({
        accountId: 'acct',
        authority: { ok: true, sealed, fillId: 'fill_0123456789abcdef', expiresAt: 1, origin: SITES[0]! },
        browser: { ok: true, page: { tabId: 'tab-1', url: 'https://shop.example/home', title: 'Home' }, filled: { username: true, password: true, totp: true } },
      }),
    );
    expect([result.includes(PASSWORD), result.includes(sealed.epk), result.includes('fill_0123456789abcdef'), result.includes(CODE)]).toEqual([false, false, false, false]);
  });
});
