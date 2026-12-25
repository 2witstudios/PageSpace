import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

/**
 * Everything the shell imports statically is downloaded and run before a phone can answer its
 * first tap. This walks those imports and holds out the libraries that belong to a screen
 * someone opens later. If it fails, import the file you need instead of its folder's index, or
 * load the screen with next/dynamic.
 */
const SRC = path.resolve(__dirname, '../../../..');
const EXTENSIONS = ['.ts', '.tsx', '/index.ts', '/index.tsx', ''];

const resolveLocal = (from: string, specifier: string): string | null => {
  const base = specifier.startsWith('@/')
    ? path.join(SRC, specifier.slice(2))
    : specifier.startsWith('.') ? path.resolve(path.dirname(from), specifier) : null;
  if (base === null) return null;
  return EXTENSIONS.map((extension) => base + extension).find((file) => existsSync(file) && statSync(file).isFile()) ?? null;
};

const isTypeOnly = (statement: ts.ImportDeclaration | ts.ExportDeclaration): boolean => {
  if (ts.isExportDeclaration(statement)) return statement.isTypeOnly;
  const clause = statement.importClause;
  if (clause === undefined) return false;
  if (clause.isTypeOnly) return true;
  const named = clause.namedBindings;
  return clause.name === undefined && named !== undefined && ts.isNamedImports(named)
    && named.elements.length > 0 && named.elements.every((element) => element.isTypeOnly);
};

const staticImports = (file: string): readonly string[] =>
  ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest).statements.flatMap((statement) =>
    (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))
      && statement.moduleSpecifier !== undefined
      && ts.isStringLiteral(statement.moduleSpecifier)
      && !isTypeOnly(statement)
      ? [statement.moduleSpecifier.text]
      : []);

/** Each package the entry loads, with the files that lead to it. */
const packagesLoadedBy = (entry: string): ReadonlyMap<string, string> => {
  const parents = new Map<string, string | null>([[entry, null]]);
  const packages = new Map<string, string>();
  const chain = (file: string | null): string =>
    file === null ? '' : `${chain(parents.get(file) ?? null)} > ${path.relative(SRC, file)}`;
  const queue = [entry];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    if (!/\.tsx?$/.test(file)) continue;
    for (const specifier of staticImports(file)) {
      const local = resolveLocal(file, specifier);
      if (local !== null) {
        if (!parents.has(local)) {
          parents.set(local, file);
          queue.push(local);
        }
      } else if (!packages.has(specifier)) {
        packages.set(specifier, chain(file));
      }
    }
  }
  return packages;
};

describe('what the shell loads first', () => {
  const packages = packagesLoadedBy(path.join(SRC, 'imago/ui/frame/shell/shell.tsx'));

  test('the walk reaches the chat', () => {
    expect(packages.has('streamdown')).toBe(true);
  });

  test.each([
    ['cron-parser', 'the workflow form'],
    ['react-day-picker', 'a date picker someone opened'],
    ['react-hook-form', 'the agent settings screen'],
  ])('%s waits for %s', (name) => {
    expect(packages.get(name)).toBeUndefined();
  });
});
