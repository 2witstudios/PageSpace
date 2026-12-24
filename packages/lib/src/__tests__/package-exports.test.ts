import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Building apps/web traces every import in its server files, and Next's tracer read and parsed this whole
 * package.json again for each `@pagespace/lib/…` import, holding thousands of copies at once. At 206 KB that
 * step peaked at 7.7 GB of heap and builds ran out of memory; at 97 KB, at 5.4 GB. Web's build now patches the
 * tracer to parse it once (apps/web/scripts/patch-next-tracer.mjs), which takes 2.0 GB at either size. The
 * limit stays as a second guard, for a build without the patch.
 */
const packageRoot = resolve(__dirname, '../..');
const manifest = readFileSync(resolve(packageRoot, 'package.json'), 'utf8');
const exported = Object.entries((JSON.parse(manifest) as { exports: Record<string, unknown> }).exports);

const MAX_BYTES = 125_000;

describe('@pagespace/lib package exports', () => {
  it('given an entry, should name its file once: "./name": "./dist/name.js"', () => {
    // TypeScript finds the .d.ts beside the .js, so an object with types/import/require says nothing more.
    const long = exported.filter(([, target]) => typeof target !== 'string').map(([name]) => name);
    expect(long, 'write each export as a plain string; the long form is twice the size (see above)').toEqual([]);
  });

  it('given an entry, should point at a built file that has a source', () => {
    const missing = exported.filter(([, target]) => {
      const source = /^\.\/dist\/(.+)\.js$/.exec(String(target))?.[1];
      return !source || !['ts', 'tsx'].some((ext) => existsSync(resolve(packageRoot, 'src', `${source}.${ext}`)));
    });
    expect(missing).toEqual([]);
  });

  it(`given the whole manifest, should stay under ${MAX_BYTES} bytes`, () => {
    expect(
      Buffer.byteLength(manifest),
      'without the tracer patch, a packages/lib/package.json this large would run the web build out of memory (see above). ' +
        'Remove exports nothing imports before raising this.',
    ).toBeLessThan(MAX_BYTES);
  });
});
