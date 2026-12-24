import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOKEN_ROUTES, trimAddress } from '@pagespace/lib/observability/trim-addresses';

/** A part of a route named like this may hold a value that opens something, not just an id. */
const TOKEN_LIKE = /token|code|secret|signature|key|nonce|otp|ticket|credential|password/i;

/** Named like a token, but not one. */
const NOT_TOKENS: Readonly<Record<string, string>> = {
  tokenId: 'the row id of a token, which opens nothing',
  passkeyId: 'the row id of a passkey, which opens nothing',
  key: "a feature flag's name in the admin app",
};

const SAMPLE = 'a1b2c3d4e5';
const APPS = join(__dirname, '../../../../..');

const folderRoutes = ['web', 'admin'].flatMap((app) =>
  readdirSync(join(APPS, app, 'src/app'), { recursive: true, encoding: 'utf8' })
    .filter((path) => /(?:^|\/)(?:page|route)\.tsx?$/.test(path))
    .map((path) => `/${path.split('/').slice(0, -1).filter((part) => !/^\(.*\)$/.test(part)).join('/')}`));

/** The other two servers name their routes in code: `/:contentHash/original`. */
const codeRoutes = ['processor', 'control-plane'].flatMap((app) => {
  const root = join(APPS, app, 'src');
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts') && !path.includes('__tests__'))
    .flatMap((path) => [...readFileSync(join(root, path), 'utf8').matchAll(/['"`](\/[^'"`\s]*:[a-z]\w*[^'"`\s]*)['"`]/gi)])
    .map((match) => match[1].replace(/:([a-z]\w*)/gi, '[$1]'));
});

const isToken = (name: string) => TOKEN_LIKE.test(name) && !(name in NOT_TOKENS);
const names = (route: string) => [...route.matchAll(/\[+(?:\.{3})?(\w+)\]+/g)].map((match) => match[1]);
const withToken = [...new Set([...folderRoutes, ...codeRoutes])].filter((route) => names(route).some(isToken));

describe('addresses in reports', () => {
  it('should find the routes of every server', () => {
    expect(withToken.length).toBeGreaterThan(5);
    expect(folderRoutes.length).toBeGreaterThan(100);
    expect(codeRoutes).toContain('/[contentHash]/original');
  });

  it.each(withToken)('given %s, should be covered by TOKEN_ROUTES', (route) => {
    const address = route.replace(/\[+(?:\.{3})?(\w+)\]+/g, (part, name: string) => (isToken(name) ? SAMPLE : part));
    expect(address).toContain(SAMPLE);
    expect(trimAddress(address), 'add this route to TOKEN_ROUTES in trim-addresses.ts, or its part to NOT_TOKENS with a reason').toBe(route);
  });

  it('should leave every other route as it is', () => {
    const others = [...new Set([...folderRoutes, ...codeRoutes])].filter((route) => !withToken.includes(route));
    expect(others.filter((route) => trimAddress(route) !== route)).toEqual([]);
  });

  it.each(TOKEN_ROUTES)('given %s on the list, should still be a route', (listed) => {
    expect(withToken.some((route) => `${route}/`.includes(`${listed}/`))).toBe(true);
  });
});
