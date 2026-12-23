import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { imagoPathAt, movedAddress } from '@pagespace/lib/imago/imago-routes';

// The two inventories, read from disk: every page classic still has must have an Imago screen its
// address moves to. (Its /orgs, /notifications and /account pages are gone: Imago has the address.)
describe('every classic page has an Imago screen', () => {
  const app = path.resolve(__dirname, '../../../app');
  const pagesUnder = (root: string): string[][] =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => path.basename(file) === 'page.tsx')
      .map((file) => path.dirname(file).split(path.sep).filter((part) => part !== '.' && !/^\(.*\)$/.test(part)));

  const classicPages = ['dashboard', 'settings'].flatMap((area) =>
    pagesUnder(path.join(app, '(classic)', area)).map((parts) => `/${[area, ...parts].join('/')}`),
  );
  // `[[...path]]` also matches nothing; `[id]` matches any one segment. The catch-all at the root is
  // a 404 page, not a screen.
  const imagoScreens = pagesUnder(path.join(app, '(imago)'))
    .filter((parts) => parts[0] !== '[[...missing]]')
    .map((parts) => new RegExp(`^/${parts.join('/').replace(/\/\[\[\.\.\.[^\]]+\]\]/g, '(/.+)?').replace(/\[[^\]]+\]/g, '[^/]+')}$`));

  it('should find both inventories', () => {
    expect(classicPages.length).toBeGreaterThan(45);
    expect(imagoScreens.length).toBeGreaterThan(60);
  });

  it.each(classicPages)('given %s, should open a screen that exists', (page) => {
    const url = page.replace(/\/\[\[\.\.\.[^\]]+\]\]/g, '').replace(/\[([^\]]+)\]/g, '$1');
    const address = movedAddress(url, '');
    expect(address).not.toBeNull();
    const { pathname } = new URL(address ?? '', 'https://pagespace.ai');
    expect(imagoPathAt(pathname)).not.toBeNull();
    expect(imagoScreens.some((screen) => screen.test(pathname))).toBe(true);
  });
});
