import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { IMAGO_FIXED_ROUTES } from '@pagespace/lib/imago/imago-routes';
import { resolveDeepLink } from '../deep-links';

describe('resolveDeepLink', () => {
  it('routes a claimed invite link to the in-app invite route', () => {
    expect(resolveDeepLink('https://pagespace.ai/invite/abc123')).toEqual({
      kind: 'route',
      path: '/invite/abc123',
    });
  });

  it('tolerates a trailing slash', () => {
    expect(resolveDeepLink('https://pagespace.ai/invite/abc123/')).toEqual({
      kind: 'route',
      path: '/invite/abc123',
    });
  });

  it('ignores query and hash, which the invite route does not read', () => {
    expect(resolveDeepLink('https://pagespace.ai/invite/abc123?utm=x#frag')).toEqual({
      kind: 'route',
      path: '/invite/abc123',
    });
  });

  it('re-encodes a token so it survives being put back into a path', () => {
    expect(resolveDeepLink('https://pagespace.ai/invite/a%20b')).toEqual({
      kind: 'route',
      path: '/invite/a%20b',
    });
  });

  it('does not treat a multi-segment path as an invite token', () => {
    // Invite params are a single opaque segment; anything deeper is not ours.
    expect(resolveDeepLink('https://pagespace.ai/invite/a/b')).toEqual({
      kind: 'external',
      url: 'https://pagespace.ai/invite/a/b',
    });
  });

  it('hands an unrouted path on the claimed host back to the browser', () => {
    // A link the app cannot complete must still complete somewhere, or claiming
    // the path would turn a working Safari link into a dead one.
    expect(resolveDeepLink('https://pagespace.ai/pricing')).toEqual({
      kind: 'external',
      url: 'https://pagespace.ai/pricing',
    });
  });

  it.each([
    ['a different host', 'https://evil.example/invite/abc123'],
    ['a suffix lookalike host', 'https://pagespace.ai.evil.example/invite/abc123'],
    // Guards exact-match specifically: this is the host an `endsWith`
    // check would wave through, and the suffix case above would not catch
    // that regression.
    ['a prefix lookalike host', 'https://evilpagespace.ai/invite/abc123'],
    ['a subdomain the entitlement does not claim', 'https://app.pagespace.ai/invite/abc123'],
    ['plain http', 'http://pagespace.ai/invite/abc123'],
    ['a relative path', '/invite/abc123'],
    ['unparseable input', 'not a url'],
  ])('returns null for %s', (_label, url) => {
    expect(resolveDeepLink(url)).toBeNull();
  });

  it('does not throw on a malformed escape sequence', () => {
    // `decodeURIComponent('%')` raises URIError. This runs during listener
    // setup, so a throw here would abort it and leave the app with no
    // warm-start listener for the rest of the session.
    expect(() => resolveDeepLink('https://pagespace.ai/invite/%')).not.toThrow();
    expect(resolveDeepLink('https://pagespace.ai/invite/%')).toEqual({
      kind: 'external',
      url: 'https://pagespace.ai/invite/%',
    });
  });

  it('ignores the auth-exchange custom scheme', () => {
    // /api/auth/desktop/exchange redeems its code with no PKCE binding, so
    // whichever app receives the code can take a session. Routing it from here
    // would extend that surface before the binding exists.
    expect(resolveDeepLink('pagespace://auth-exchange?code=stolen')).toBeNull();
  });

  describe('magic links requested from the app', () => {
    it('routes a claimed magic link to the in-app redemption page', () => {
      expect(resolveDeepLink('https://pagespace.ai/auth/magic-link/ps_magic_abc')).toEqual({
        kind: 'route',
        path: '/auth/magic-link/ps_magic_abc',
      });
    });

    it('carries `next` through, re-encoded, because the page forwards it to the server', () => {
      expect(
        resolveDeepLink('https://pagespace.ai/auth/magic-link/ps_magic_abc?next=%2Fdashboard%2Fd1'),
      ).toEqual({
        kind: 'route',
        path: '/auth/magic-link/ps_magic_abc?next=%2Fdashboard%2Fd1',
      });
    });

    it('drops every query param other than `next`', () => {
      expect(resolveDeepLink('https://pagespace.ai/auth/magic-link/ps_magic_abc?utm=x#f')).toEqual({
        kind: 'route',
        path: '/auth/magic-link/ps_magic_abc',
      });
    });

    it('tolerates a trailing slash', () => {
      expect(resolveDeepLink('https://pagespace.ai/auth/magic-link/ps_magic_abc/')).toEqual({
        kind: 'route',
        path: '/auth/magic-link/ps_magic_abc',
      });
    });

    it('does not treat a multi-segment path as a token', () => {
      expect(resolveDeepLink('https://pagespace.ai/auth/magic-link/a/b')).toEqual({
        kind: 'external',
        url: 'https://pagespace.ai/auth/magic-link/a/b',
      });
    });

    it('hands a malformed escape back to the browser instead of throwing', () => {
      expect(resolveDeepLink('https://pagespace.ai/auth/magic-link/%')).toEqual({
        kind: 'external',
        url: 'https://pagespace.ai/auth/magic-link/%',
      });
    });

    it('leaves the rest of /auth alone — only the magic-link page is claimed', () => {
      expect(resolveDeepLink('https://pagespace.ai/auth/signin')).toEqual({
        kind: 'external',
        url: 'https://pagespace.ai/auth/signin',
      });
    });

    it('still refuses a lookalike host', () => {
      expect(resolveDeepLink('https://pagespace.ai.evil.example/auth/magic-link/ps_magic_abc')).toBeNull();
    });
  });
});

describe('links to the app\'s own screens', () => {
  it.each([
    ['home', '/d', '/d'],
    ['a page in a drive', '/d/d1/files/p1', '/d/d1/files/p1'],
    ['a page by its id', '/p/p1', '/p/p1'],
    ['a direct message', '/dm/c1', '/dm/c1'],
    ['a conversation', '/c/c1', '/c/c1'],
    ['notifications', '/notifications', '/notifications'],
    ['query and hash kept', '/account/connections?tab=pending#x', '/account/connections?tab=pending#x'],
    ['an old page address', '/dashboard/d1/p1', '/d/d1/files/p1'],
    ['an old settings address', '/settings/ai', '/account/ai'],
    ['an old imago address', '/imago/d1/files/p1', '/d/d1/files/p1'],
  ])('opens %s', (_label, link, screen) => {
    expect(resolveDeepLink(`https://pagespace.ai${link}`)).toEqual({ kind: 'screen', path: screen });
  });

  it('routes a share link, which answers signed-out visitors', () => {
    expect(resolveDeepLink('https://pagespace.ai/s/tok')).toEqual({ kind: 'route', path: '/s/tok' });
  });

  it.each(['/', '/blog/post', '/dashboardx', '/s/a/b', '/s/%', '/oauth/consent', '/dashboard/d1/f1/view', '/d//evil.example'])(
    'leaves %s to the browser',
    (link) => {
      expect(resolveDeepLink(`https://pagespace.ai${link}`)).toMatchObject({ kind: 'external' });
    },
  );
});

type Component = { readonly '/'?: string; readonly '?'?: Record<string, string>; readonly exclude?: boolean };

/** Apple's matching: components in order, the first that matches decides. `*` is any run, `?*` at least one character. */
const claims = (components: readonly Component[], link: string): boolean => {
  const url = new URL(link, 'https://pagespace.ai');
  const matches = (pattern: string, value: string) =>
    new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\?/g, '.').replace(/\*/g, '.*')}$`).test(value);
  const hit = components.find((component) =>
    matches(component['/'] ?? '*', url.pathname) &&
    Object.entries(component['?'] ?? {}).every(([name, pattern]) => matches(pattern, url.searchParams.get(name) ?? '')));
  return hit !== undefined && hit.exclude !== true;
};

describe('the apple-app-site-association file', () => {
  const file = path.resolve(__dirname, '../../../../../marketing/public/.well-known/apple-app-site-association');
  const aasa = JSON.parse(readFileSync(file, 'utf8')) as {
    applinks: { details: { appIDs: string[]; components: Component[] }[] };
  };
  const [{ appIDs, components }] = aasa.applinks.details;

  it('names the iOS app', () => {
    expect(appIDs).toEqual(['M96WTV3CKX.ai.pagespace.ios']);
  });

  it.each([
    '/invite/t', '/auth/magic-link/t', '/s/t', '/d', '/d/d1', '/d/d1/files/p1', '/dashboard/d1/p1', '/settings/ai', '/imago',
    '/account/connections?tab=pending',
    ...IMAGO_FIXED_ROUTES.map((name) => `/${name}/x`).filter((link) => link !== '/notifications/x'),
    '/notifications',
  ])('claims %s, and the resolver opens it in the app', (link) => {
    expect(claims(components, link)).toBe(true);
    expect(resolveDeepLink(`https://pagespace.ai${link}`)?.kind).toMatch(/^(route|screen)$/);
  });

  it.each([
    '/', '/pricing', '/blog/x', '/docs', '/terms', '/api/auth/google/callback', '/auth/signin', '/oauth/consent', '/activate',
    // Flows that started in Safari have to finish there.
    '/d?auth=success', '/d/d1?invited=1&auth=success', '/account/integrations?connected=true', '/account/integrations?error=x',
    '/account/billing', '/account/plan?checkout=pending', '/account/usage?credits=pending', '/orgs/o1/settings/billing',
    '/orgs/o1/settings?redirect_status=succeeded', '/dashboard/d1/f1/view',
  ])('leaves %s to the browser', (link) => {
    expect(claims(components, link)).toBe(false);
  });
});
