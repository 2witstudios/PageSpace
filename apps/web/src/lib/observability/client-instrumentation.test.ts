import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const web = join(__dirname, '../../..');

// Next loads one client instrumentation file and prefers src/: a second one there would silently
// turn off the first, and browser error reporting with it.
describe('client instrumentation', () => {
  it('is one file, at the root of the app', () => {
    const files = ['ts', 'tsx', 'js', 'jsx', 'mjs'].flatMap((ext) => [`instrumentation-client.${ext}`, `src/instrumentation-client.${ext}`]);
    expect(files.filter((file) => existsSync(join(web, file)))).toEqual(['instrumentation-client.ts']);
  });

  it('sets up error reporting, and the pop listener before it', () => {
    const source = readFileSync(join(web, 'instrumentation-client.ts'), 'utf8');
    const listener = source.indexOf("addEventListener('popstate'");
    expect(listener).toBeGreaterThan(-1);
    expect(source.indexOf('Sentry.init(')).toBeGreaterThan(listener);
    expect(source).toContain('export const onRouterTransitionStart');
  });
});
