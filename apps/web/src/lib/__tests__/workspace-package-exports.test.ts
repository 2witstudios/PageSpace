import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * next.config.ts leaves `@pagespace/*` out of the Node server bundle, so a
 * server-rendered module loads it from the package's `exports` map. TypeScript
 * and vitest resolve the same import to `packages/*\/src` through path aliases,
 * so a missing export passes both and fails only in the production build.
 */

const srcRoot = resolve(__dirname, '../..');
const repoRoot = resolve(srcRoot, '../../..');

const exportsOf = (name: string): Set<string> => {
  const file = resolve(repoRoot, 'packages', name, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8')) as { exports: Record<string, unknown> };
  return new Set(Object.keys(pkg.exports));
};

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.(test|d)\.tsx?$/.test(entry.name) ? [full] : [];
  });

// `import type … from` and `export type … from` are erased, so they need no export.
const RUNTIME_IMPORT =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\b)[^;'"]*?from\s*['"]@pagespace\/(lib|db)\/([^'"]+)['"]|\bimport\(\s*['"]@pagespace\/(lib|db)\/([^'"]+)['"]/g;

describe('@pagespace package subpaths used by apps/web', () => {
  it('given a runtime import, should name a subpath the package exports', () => {
    const exported = { lib: exportsOf('lib'), db: exportsOf('db') };
    let seen = 0;
    const missing = sourceFiles(srcRoot).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(RUNTIME_IMPORT)].flatMap((match) => {
        seen += 1;
        const name = (match[1] ?? match[3]) as 'lib' | 'db';
        const subpath = match[2] ?? match[4];
        return exported[name].has(`./${subpath}`)
          ? []
          : [`@pagespace/${name}/${subpath} in ${relative(srcRoot, file)}`];
      }),
    );

    expect(seen).toBeGreaterThan(100);
    expect(missing).toEqual([]);
  });
});
