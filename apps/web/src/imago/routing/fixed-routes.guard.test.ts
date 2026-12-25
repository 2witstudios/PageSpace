import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { IMAGO_FIXED_ROUTES, IMAGO_HOME_PATH, imagoAddress, imagoPathAt } from '@pagespace/lib/imago/imago-routes';
import { SIGNIN_NEXT_ALLOWED_PREFIXES } from '@/lib/auth/url-utils';
import { nextConfig } from '../../../next.config';
import { config } from '../../middleware';

/**
 * IMAGO_FIXED_ROUTES is the one list of the names that sit beside /d. A route missing from it would
 * be read as a drive (/d/<name>), so its links would open the wrong place. This holds the list to
 * the route folders on disk and to every place that has to spell the names out.
 */
const app = path.resolve(__dirname, '../../app');
const folders = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
/** A folder's address segments: route groups `(x)` add none, so look inside them. */
const segments = (dir: string): string[] =>
  folders(dir).flatMap((name) => (/^\(.*\)$/.test(name) ? segments(path.join(dir, name)) : [name]));

const areas = [IMAGO_HOME_PATH.slice(1), ...IMAGO_FIXED_ROUTES].sort();
const sorted = (names: readonly string[]) => [...new Set(names)].sort();

describe('the one list of Imago’s top-level routes', () => {
  test('names every top-level route folder, and nothing else', () => {
    const notRoutes = ['[[...missing]]', 'theme'];
    expect(sorted(segments(path.join(app, '(imago)')).filter((name) => !notRoutes.includes(name)))).toEqual(areas);
  });

  test('shares no name with classic’s pages, API routes or files at the root', () => {
    const taken = [...segments(path.join(app, '(standalone)')), ...folders(app), ...readdirSync(path.resolve(app, '../../public'))];
    expect(areas.filter((name) => taken.includes(name))).toEqual([]);
  });

  test('is what the middleware runs on, whatever prefetch header a client sends', () => {
    const matched = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig, url, headers: { 'next-router-prefetch': '1' } });
    expect(areas.filter((name) => !matched(`/${name}`) || !matched(`/${name}/x`))).toEqual([]);
    expect(matched('/auth/signin')).toBe(false);
  });

  test('is what sign-in may return to', () => {
    expect(areas.filter((name) => !SIGNIN_NEXT_ALLOWED_PREFIXES.includes(`/${name}`))).toEqual([]);
  });

  test('maps each name to itself, both ways', () => {
    for (const name of IMAGO_FIXED_ROUTES) {
      expect(imagoAddress(`/${name}/x?a=1#b`)).toBe(`/${name}/x?a=1#b`);
      expect(imagoPathAt(`/${name}/x`)).toBe(`/${name}/x`);
    }
  });
});
