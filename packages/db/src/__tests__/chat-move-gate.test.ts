import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { movesChats, splitMigrations } from '../chat-move-gate';

const folder = fileURLToPath(new URL('../../drizzle', import.meta.url));

describe('movesChats', () => {
  it('given either the release or the Compose files don\'t ask for it, should not move anything', () => {
    expect(movesChats({ onUpgrade: true, before: null }, '1')).toBe(true);
    for (const env of [undefined, '', '0', 'true']) expect(movesChats({ onUpgrade: true, before: null }, env)).toBe(false);
    expect(movesChats({ onUpgrade: false, before: null }, '1')).toBe(false);
  });
});

describe('splitMigrations', () => {
  const migrations = readMigrationFiles({ migrationsFolder: folder });

  it('given a tag, should put that migration and all after it in the second part', () => {
    const { first, rest } = splitMigrations(migrations, '0421_dusty_vance_astro', folder);
    expect([...first, ...rest]).toEqual(migrations);
    expect(first.length).toBe(390);
    expect(splitMigrations(migrations, null, folder)).toEqual({ first: migrations, rest: [] });
  });

  it('given a tag that is not in the journal, should refuse rather than migrate past it', () => {
    expect(() => splitMigrations(migrations, '9999_gone', folder)).toThrow('9999_gone');
  });
});
