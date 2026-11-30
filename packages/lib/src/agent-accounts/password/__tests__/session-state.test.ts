import { describe, it } from 'vitest';
import { assert } from './riteway';
import { cookieBelongsToSites, filterStorageStateToSites, sitesShareCookies, fromSessionMaterial, isSessionToken, siteStateChanged, sessionKnownValues, toSessionMaterial, type BrowserStorageState } from '../session-state';

const SITES = ['https://shop.example.com:443', 'https://login.example.com:443'];
const cookie = (domain: string, name = 'sid', value = 'token-0123456789abcdef') => ({ name, value, domain, path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const });

describe('cookieBelongsToSites', () => {
  it('keeps host-only cookies of a site and domain cookies a site falls under; drops everything else', () => {
    const domains = ['shop.example.com', '.example.com', 'login.example.com', 'evil.example.com', '.evil.example.com', 'idp.other.net', '.com', 'example.com.evil.net', ''];
    assert({
      given: 'cookies for the sites, their parent domain, a sibling subdomain, another site, a bare TLD and a lookalike',
      should: 'keep only those a browser would send to one of the sites',
      actual: domains.map((domain) => cookieBelongsToSites({ domain, allowedOrigins: SITES })),
      expected: [true, true, true, false, false, false, false, false, false],
    });
  });
});

describe('filterStorageStateToSites', () => {
  it('keeps only the sites’ cookies and localStorage, and counts what it dropped', () => {
    const state: BrowserStorageState = {
      cookies: [cookie('shop.example.com'), cookie('idp.other.net', 'idp'), cookie('tracker.ads.net', 't')],
      origins: [
        { origin: 'https://shop.example.com', localStorage: [{ name: 'auth', value: 'local-token-abcdef0123' }] },
        { origin: 'https://idp.other.net', localStorage: [{ name: 'x', value: 'y' }] },
        { origin: 'http://shop.example.com', localStorage: [{ name: 'insecure', value: 'z' }] },
      ],
    };
    const filtered = filterStorageStateToSites({ state, allowedOrigins: SITES });
    assert({
      given: 'a captured state that picked up an identity provider, a tracker and an http origin',
      should: 'keep the shop cookie and the shop https origin only',
      actual: { cookies: filtered.state.cookies.map((c) => c.domain), origins: filtered.state.origins.map((o) => o.origin), dropped: [filtered.droppedCookies, filtered.droppedOrigins] },
      expected: { cookies: ['shop.example.com'], origins: ['https://shop.example.com'], dropped: [2, 2] },
    });
  });
});

describe('the stored form', () => {
  it('round-trips through storage-state-v1, bound to a person and an end, with session cookies kept as session cookies', () => {
    const state: BrowserStorageState = { cookies: [cookie('shop.example.com'), { ...cookie('.example.com', 'remember'), expires: 1_900_000_000 }], origins: [{ origin: 'https://shop.example.com', localStorage: [{ name: 'auth', value: 'v' }] }] };
    const material = toSessionMaterial({ state, boundUserId: 'user_1', boundAgent: { kind: 'agent', agentPageId: 'page_a' }, notAfter: 5 });
    assert({
      given: 'a filtered state',
      should: 'store canonical origins and null expiry for session cookies, and read back the same state',
      actual: { format: material.format, bound: [material.boundUserId, material.notAfter], expires: material.cookies.map((c) => c.expires), origin: material.storage?.[0]?.origin, back: fromSessionMaterial(material) },
      expected: { format: 'storage-state-v1', bound: ['user_1', 5], expires: [null, 1_900_000_000], origin: 'https://shop.example.com:443', back: state },
    });
  });
});

describe('sessionKnownValues', () => {
  it('scrubs tokens, never short flags', () => {
    const state: BrowserStorageState = { cookies: [cookie('shop.example.com', 'sid', 'token-0123456789abcdef'), cookie('shop.example.com', 'lang', 'en'), cookie('shop.example.com', 'ok', 'true')], origins: [{ origin: 'https://shop.example.com', localStorage: [{ name: 'jwt', value: 'eyJhbGciOiJIUzI1NiJ9.x.y' }] }] };
    assert({ given: 'a token, two flags and a stored JWT', should: 'list the token and the JWT only', actual: sessionKnownValues(state), expected: ['token-0123456789abcdef', 'eyJhbGciOiJIUzI1NiJ9.x.y'] });
  });
});

describe('isSessionToken', () => {
  it('scrubs anything 12 or longer and short random tokens; leaves words and plain numbers', () => {
    const values = ['a1b2c3', 'Zx9_k2Lm', 'k8s-token1', 'true', 'en', 'light', '2024', '123456789', 'dark-mode', 'abc12', 'authenticated', 'Ada Lovelace the 2nd', 'ada2024@example.com', 'deadbeefcafebabedeadbeefcafebabe', '{"a":"b1"}'];
    assert({
      given: 'short tokens, flags, words, numbers, a long word, a display name, an email, a long hex value and JSON',
      should: 'mark only the token-shaped values',
      actual: values.map(isSessionToken),
      expected: [true, true, true, false, false, false, false, false, false, false, false, false, false, true, false],
    });
  });
});

describe('sessionKnownValues with structured storage', () => {
  it('registers the tokens inside a JSON value (raw or URI-encoded)', () => {
    const json = JSON.stringify({ access_token: 'at_0123456789abcdef', refresh: { token: 'r1x9q2' }, theme: 'dark', expires: 3600 });
    const state: BrowserStorageState = { cookies: [cookie('shop.example.com', 'auth', encodeURIComponent(JSON.stringify({ sid: 'S3ss10nZ' })))], origins: [{ origin: 'https://shop.example.com', localStorage: [{ name: 'auth', value: json }] }] };
    const known = sessionKnownValues(state);
    assert({
      given: 'a URI-encoded JSON cookie and a JSON localStorage entry',
      should: 'scrub the nested tokens, never the flags inside',
      // The whole JSON text is not token-shaped (quotes, braces): its tokens are registered instead.
      actual: ['at_0123456789abcdef', 'r1x9q2', 'S3ss10nZ', json, 'dark', '3600'].map((value) => known.includes(value)),
      expected: [true, true, true, false, false, false],
    });
  });
});

describe('siteStateChanged', () => {
  it('sees a new or changed cookie or stored value, and nothing when the state is the same', () => {
    const before: BrowserStorageState = { cookies: [cookie('shop.example.com', 'sid', 'old-0123456789')], origins: [{ origin: 'https://shop.example.com', localStorage: [{ name: 'a', value: '1' }] }] };
    const changedCookie: BrowserStorageState = { ...before, cookies: [cookie('shop.example.com', 'sid', 'new-0123456789')] };
    const addedStorage: BrowserStorageState = { ...before, origins: [{ origin: 'https://shop.example.com', localStorage: [{ name: 'a', value: '1' }, { name: 'jwt', value: 'x' }] }] };
    const removedOnly: BrowserStorageState = { cookies: [], origins: [] };
    assert({ given: 'the same state, a changed cookie, an added stored value, and only removals', should: 'be false, true, true, false', actual: [before, changedCookie, addedStorage, removedOnly].map((after) => siteStateChanged({ before, after })), expected: [false, true, true, false] });
  });
});

describe('sitesShareCookies (review M1; delta: public suffix list)', () => {
  const share = (a: string[], b: string[]) => sitesShareCookies({ a, b });
  it('treats sites under one registrable domain as sharing cookies, and sites under different ones — even on one public suffix — as separate', () => {
    assert({
      given: 'the same site; sibling subdomains; a site and its parent; two sites of one co.uk domain; different domains; two co.uk domains; two github.io sites; a mixed list',
      should: 'share for the first four and the mixed list; not for different domains, different co.uk domains or different github.io sites',
      actual: [
        share(['https://shop.example.com:443'], ['https://shop.example.com:443']),
        share(['https://mail.example.com:443'], ['https://calendar.example.com:443']),
        share(['https://example.com:443'], ['https://www.example.com:443']),
        share(['https://a.example.co.uk:443'], ['https://b.example.co.uk:443']),
        share(['https://shop.example.com:443'], ['https://shop.example.org:443']),
        share(['https://example.co.uk:443'], ['https://other.co.uk:443']),
        share(['https://alice.github.io:443'], ['https://bob.github.io:443']),
        share(['https://x.example.org:443', 'https://mail.example.com:443'], ['https://calendar.example.com:443']),
      ],
      expected: [true, true, true, true, false, false, false, true],
    });
  });

  it('compares IP addresses and single-label hosts exactly, and scopes an unlisted suffix as the browser does (its last two labels)', () => {
    assert({
      given: 'two IPs, two IPs ending alike, one IP on two ports, two single-label hosts, and two hosts under an unlisted suffix',
      should: 'separate, separate, share, separate, and share (a browser lets both set a .login.test cookie)',
      actual: [
        share(['https://10.0.0.1:443'], ['https://10.0.0.2:443']),
        share(['https://10.1.0.1:443'], ['https://10.2.0.1:443']),
        share(['https://10.0.0.1:443'], ['https://10.0.0.1:8443']),
        share(['https://intranet:443'], ['https://wiki:443']),
        share(['https://mail.login.test:443'], ['https://calendar.login.test:443']),
      ],
      expected: [false, false, true, false, true],
    });
  });
});
