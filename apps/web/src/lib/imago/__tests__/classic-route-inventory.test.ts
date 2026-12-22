import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { imagoPathForClassic } from '@pagespace/lib/imago/imago-routes';

// The two inventories, read from disk: a classic page added later must land on a screen Imago has.
describe('every classic page has an Imago screen', () => {
  const apps = path.resolve(__dirname, '../../../../../../apps');
  const pagesUnder = (root: string): string[] =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => path.basename(file) === 'page.tsx')
      .map((file) => `/${path.dirname(file).split(path.sep).filter((part) => part !== '.' && !/^\(.*\)$/.test(part)).join('/')}`);

  const webApp = path.join(apps, 'web/src/app');
  const classicPages = ['dashboard', 'settings', 'orgs', 'notifications', 'account'].flatMap((area) =>
    pagesUnder(path.join(webApp, area)).map((page) => (page === '/' ? `/${area}` : `/${area}${page}`)),
  );
  // `[[...path]]` also matches nothing; `[id]` matches any one segment.
  const imagoScreens = pagesUnder(path.join(apps, 'imago/src/app')).map(
    (page) => new RegExp(`^/imago${page === '/' ? '' : page.replace(/\/\[\[\.\.\.[^\]]+\]\]/g, '(/.+)?').replace(/\[[^\]]+\]/g, '[^/]+')}$`),
  );

  it('should find both inventories', () => {
    expect(classicPages.length).toBeGreaterThan(60);
    expect(imagoScreens.length).toBeGreaterThan(60);
  });

  it.each(classicPages)('given %s, should open a screen that exists', (page) => {
    const url = page.replace(/\/\[\[\.\.\.[^\]]+\]\]/g, '').replace(/\[([^\]]+)\]/g, '$1');
    const imago = imagoPathForClassic(url);
    expect(imago).not.toBeNull();
    expect(imagoScreens.some((screen) => screen.test(imago ?? ''))).toBe(true);
  });
});
