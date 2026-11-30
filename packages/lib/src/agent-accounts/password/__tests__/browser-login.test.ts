import { describe, it } from 'vitest';
import { createHash } from 'node:crypto';
import { assert } from './riteway';
import { BROWSER_LOGIN_OPERATION, browserLoginBody, canonicalizeBrowserLogin } from '../browser-login';
import type { CanonicalOrigin } from '../../canonical-request';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const allowed = ['https://login.example.com:443', 'https://shop.example.com:443'];

describe('canonicalizeBrowserLogin', () => {
  it('given an allowed origin in any spelling, should project one privilege/browser.login fill on that origin', () => {
    const a = canonicalizeBrowserLogin({ origin: 'https://Shop.example.com', allowedOrigins: allowed, sha256 });
    const b = canonicalizeBrowserLogin({ origin: 'https://shop.example.com:443/', allowedOrigins: allowed, sha256 });
    assert({
      given: 'the same origin spelled two ways',
      should: 'produce the same canonical request, whose body is the canonical JSON of the origin',
      actual: { same: JSON.stringify(a) === JSON.stringify(b), canonical: a },
      expected: {
        same: true,
        canonical: {
          ok: true,
          canonical: {
            channel: 'browser-worker',
            method: 'fill',
            origin: 'https://shop.example.com:443',
            path: '/',
            query: [],
            headers: [],
            bodySha256: sha256(browserLoginBody({ origin: 'https://shop.example.com:443' as CanonicalOrigin })),
            resources: [],
            operation: BROWSER_LOGIN_OPERATION,
          },
        },
      },
    });
  });

  it('given a site the account is not pinned to, or not an https origin, should refuse', () => {
    assert({
      given: 'another site, an http site and a URL with a path',
      should: 'refuse as not allowed, then as invalid',
      actual: ['https://evil.example.net', 'http://shop.example.com', 'https://shop.example.com/login'].map((origin) => {
        const verdict = canonicalizeBrowserLogin({ origin, allowedOrigins: allowed, sha256 });
        return verdict.ok ? 'ok' : verdict.reason;
      }),
      expected: ['origin_not_allowed', 'origin_invalid', 'origin_invalid'],
    });
  });

  it('given the login operation, should be privilege class so no standing policy can cover it', () => {
    assert({ given: 'BROWSER_LOGIN_OPERATION', should: 'be privilege/browser.login', actual: BROWSER_LOGIN_OPERATION, expected: { class: 'privilege', name: 'browser.login' } });
  });
});
