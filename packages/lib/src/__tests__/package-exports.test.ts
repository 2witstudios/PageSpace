import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Building apps/web traces every import in its server files, and Next's tracer reads and parses this
 * whole package.json again for each `@pagespace/lib/…` import, holding thousands of copies at once. Its
 * size is therefore the build's memory: at 206 KB the trace step peaked at 7.7 GB of heap, at 97 KB at
 * 5.4 GB, and Node gives up from about 6.5 GB (80% of the 8 GB limit).
 */
const packageRoot = resolve(__dirname, '../..');
const manifest = readFileSync(resolve(packageRoot, 'package.json'), 'utf8');
const exported = Object.entries((JSON.parse(manifest) as { exports: Record<string, unknown> }).exports);

const MAX_BYTES = 125_000;

describe('@pagespace/lib package exports', () => {
  it('given an entry, should name its file once: "./name": "./dist/name.js"', () => {
    // TypeScript finds the .d.ts beside the .js, so an object with types/import/require says nothing more.
    const long = exported.filter(([, target]) => typeof target !== 'string').map(([name]) => name);
    expect(long, 'write each export as a plain string; the long form costs web build memory (see above)').toEqual([]);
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
      'packages/lib/package.json is large enough to run the web build out of memory (see above). ' +
        'Remove exports nothing imports, or fix the tracer before raising this.',
    ).toBeLessThan(MAX_BYTES);
  });
});
