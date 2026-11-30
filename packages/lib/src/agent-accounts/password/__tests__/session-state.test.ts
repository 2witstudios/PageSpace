import { describe, it } from 'vitest';
import { assert } from './riteway';
import { cookieBelongsToSites, filterStorageStateToSites, fromSessionMaterial, mergeStorageState, sessionKnownValues, toSessionMaterial, type BrowserStorageState } from '../session-state';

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
    const material = toSessionMaterial({ state, boundUserId: 'user_1', notAfter: 5 });
    assert({
      given: 'a filtered state',
      should: 'store canonical origins and null expiry for session cookies, and read back the same state',
      actual: { format: material.format, bound: [material.boundUserId, material.notAfter], expires: material.cookies.map((c) => c.expires), origin: material.storage?.[0]?.origin, back: fromSessionMaterial(material) },
      expected: { format: 'storage-state-v1', bound: ['user_1', 5], expires: [null, 1_900_000_000], origin: 'https://shop.example.com:443', back: state },
    });
  });
});

describe('mergeStorageState', () => {
  it('replaces the sites’ part of the browser’s state with the restored session and keeps every other site', () => {
    const current: BrowserStorageState = { cookies: [cookie('shop.example.com', 'stale'), cookie('other.site.org', 'keep')], origins: [{ origin: 'https://other.site.org', localStorage: [{ name: 'k', value: 'v' }] }, { origin: 'https://shop.example.com', localStorage: [{ name: 'old', value: 'o' }] }] };
    const restored: BrowserStorageState = { cookies: [cookie('shop.example.com', 'fresh')], origins: [{ origin: 'https://shop.example.com', localStorage: [{ name: 'auth', value: 'a' }] }] };
    const merged = mergeStorageState({ current, restored, allowedOrigins: SITES });
    assert({
      given: 'a browser signed in elsewhere too, holding a stale cookie for the shop',
      should: 'keep the other site, drop the stale shop state and add the restored one',
      actual: { cookies: merged.cookies.map((c) => c.name), origins: merged.origins.map((o) => `${o.origin}:${o.localStorage.map((i) => i.name).join(',')}`) },
      expected: { cookies: ['keep', 'fresh'], origins: ['https://other.site.org:k', 'https://shop.example.com:auth'] },
    });
  });
});

describe('sessionKnownValues', () => {
  it('scrubs tokens, never short flags', () => {
    const state: BrowserStorageState = { cookies: [cookie('shop.example.com', 'sid', 'token-0123456789abcdef'), cookie('shop.example.com', 'lang', 'en'), cookie('shop.example.com', 'ok', 'true')], origins: [{ origin: 'https://shop.example.com', localStorage: [{ name: 'jwt', value: 'eyJhbGciOiJIUzI1NiJ9.x.y' }] }] };
    assert({ given: 'a token, two flags and a stored JWT', should: 'list the token and the JWT only', actual: sessionKnownValues(state), expected: ['token-0123456789abcdef', 'eyJhbGciOiJIUzI1NiJ9.x.y'] });
  });
});
