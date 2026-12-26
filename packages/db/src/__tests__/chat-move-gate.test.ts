import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { CHAT_MOVE_GATE, CHATS_LEFT_REFUSAL, decideChatMove, splitMigrations } from '../chat-move-gate';

const folder = fileURLToPath(new URL('../../drizzle', import.meta.url));

describe('decideChatMove', () => {
  const on = { onUpgrade: true, before: null };

  it('should move only when the release and the Compose files ask for it, and never where a person does it', () => {
    expect(decideChatMove(on, { MOVE_CHATS_DURING_MIGRATE: '1' })).toBe('move');
    expect(decideChatMove(on, { MOVE_CHATS_DURING_MIGRATE: '1', CHATS_MOVED_BY_HAND: 'true' })).toBe('warn');
    expect(decideChatMove(on, { CHATS_MOVED_BY_HAND: 'true' })).toBe('warn');
    for (const env of [{}, { MOVE_CHATS_DURING_MIGRATE: '0' }, { MOVE_CHATS_DURING_MIGRATE: 'true' }, { CHATS_MOVED_BY_HAND: 'false' }]) expect(decideChatMove(on, env)).toBe('refuse');
    for (const env of [{}, { MOVE_CHATS_DURING_MIGRATE: '1' }, { CHATS_MOVED_BY_HAND: 'true' }]) expect(decideChatMove({ onUpgrade: false, before: null }, env)).toBe('nothing');
  });

  it('should refuse in one line that says what to do, in the form the control plane keeps', () => {
    expect(CHATS_LEFT_REFUSAL).toMatch(/^Moving chats stopped: [^\n]*Compose file[^\n]*MOVE_CHATS_DURING_MIGRATE=1 bun run db:migrate[^\n]*UPGRADE\.md\.$/);
  });
});

describe('splitMigrations', () => {
  const migrations = readMigrationFiles({ migrationsFolder: folder });

  it('given a tag, should put that migration and all after it in the second part', () => {
    const { first, rest } = splitMigrations(migrations, CHAT_MOVE_GATE.before, folder);
    expect([...first, ...rest]).toEqual(migrations);
    expect(first.length).toBe(391);
    expect(splitMigrations(migrations, null, folder)).toEqual({ first: migrations, rest: [] });
  });

  it('given a tag that is not in the journal, should refuse rather than migrate past it', () => {
    expect(() => splitMigrations(migrations, '9999_gone', folder)).toThrow('9999_gone');
  });
});
