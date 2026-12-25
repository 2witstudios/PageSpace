import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every module path named under these folders must lead to a file. The type check catches an import of
 * a missing module, but a `vi.mock` path is only a string: once its file is deleted, the mock
 * silently replaces nothing.
 */
const IMAGO = import.meta.dirname;
const SRC = resolve(IMAGO, '..');
/** Imago, and the shared folders its features live in. */
const FOLDERS = ['imago', 'components', 'contexts', 'hooks', 'lib', 'services', 'stores', 'test'].map((folder) => join(SRC, folder));
/** Its probe strings name modules that do not exist. */
const PROBES = [import.meta.filename, join(SRC, 'lib/imago/__tests__/old-addresses.guard.test.ts')];
const SUFFIXES = ['', '.ts', '.tsx', '.js', '.mjs', '.d.ts', '/index.ts', '/index.tsx'];

const NAMED_MODULE =
  /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*|\bvi\s*\.\s*(?:mock|doMock|unmock|doUnmock|importActual|importMock)\s*(?:<[^\n]*?>)?\s*\(\s*(?:import\s*\(\s*)?)(['"])((?:@\/|\.{1,2}\/)[^'"\n]+)\1/g;

const namedModules = (source: string): string[] => [...source.matchAll(NAMED_MODULE)].map((match) => match[2]);

function leadsToFile(specifier: string, fromDir: string): boolean {
  const path = specifier.split('?')[0];
  const target = path.startsWith('@/') ? join(SRC, path.slice(2)) : resolve(fromDir, path);
  // The CLI's own spelling: a `.js` path that names a `.ts` file.
  if (target.endsWith('.js') && existsSync(`${target.slice(0, -3)}.ts`)) return true;
  return SUFFIXES.some((suffix) => existsSync(target + suffix) && statSync(target + suffix).isFile());
}

describe('module paths under src', () => {
  it('reads the paths out of imports and mocks', () => {
    const source = [
      "import { a } from '@/a';",
      "import './b.css';",
      "vi.mock('@/c', () => ({}));",
      "vi.mock(import('@/d'));",
      "await vi.importActual<typeof import('@/e')>('@/f');",
      "const g = await import('../g');",
      "import { h } from 'h';",
    ].join('\n');
    expect(namedModules(source)).toEqual(['@/a', './b.css', '@/c', '@/d', '@/f', '../g']);
  });

  it('tells a missing file from one that exists', () => {
    expect(leadsToFile('@/imago/app-config.test', IMAGO)).toBe(true);
    expect(leadsToFile('./app-config.test', IMAGO)).toBe(true);
    expect(leadsToFile('@/imago/no-such-module', IMAGO)).toBe(false);
  });

  it('all lead to a file', () => {
    const missing = FOLDERS.flatMap((folder) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).map((file) => join(folder, file)))
      .filter((path) => /\.tsx?$/.test(path) && !PROBES.includes(path))
      .flatMap((path) => {
        return namedModules(readFileSync(path, 'utf8'))
          .filter((specifier) => !leadsToFile(specifier, dirname(path)))
          .map((specifier) => `${relative(SRC, path)}: ${specifier}`);
      });
    expect(missing).toEqual([]);
  });
});
