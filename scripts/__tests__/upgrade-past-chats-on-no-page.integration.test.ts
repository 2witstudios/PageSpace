/**
 * A whole upgrade, by the command an install runs: `db:migrate` applies what comes before the check, moves the chats, and
 * then applies the check. On a database of its own. Requires DATABASE_URL.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CHAT_MOVE_GATE, MOVE_CHATS_ENV, MOVED_BY_HAND_ENV, splitMigrations } from '../../packages/db/src/chat-move-gate';
import { runMigrations } from '../../packages/db/src/migration-runner';
import { getTestDatabaseUrl } from './setup';

const DB_PACKAGE = path.resolve(__dirname, '../../packages/db');
const folder = path.join(DB_PACKAGE, 'drizzle');
const NAME = `psx_upgrade_${process.pid}_${Date.now().toString(36)}`;
const urlOf = (database: string) => Object.assign(new URL(getTestDatabaseUrl()), { pathname: `/${database}` }).toString();
const admin = new Pool({ connectionString: getTestDatabaseUrl(), max: 1 });

beforeAll(async () => {
  await admin.query(`CREATE DATABASE "${NAME}"`);
  const pool = new Pool({ connectionString: urlOf(NAME) });
  const { first } = splitMigrations(readMigrationFiles({ migrationsFolder: folder }), CHAT_MOVE_GATE.before, folder);
  await runMigrations(drizzle(pool), first, { migrationsSchema: 'drizzle', migrationsTable: '__drizzle_migrations' });
  await pool.end();
}, 300_000);
afterAll(async () => {
  await admin.query(`DROP DATABASE IF EXISTS "${NAME}_run" WITH (FORCE)`);
  await admin.query(`DROP DATABASE IF EXISTS "${NAME}" WITH (FORCE)`);
  await admin.end();
});

let pool: Pool;
const rows = async (query: string) => (await pool.query(query)).rows;
const texts = () => rows('SELECT * FROM messages ORDER BY id');
const upgrade = (env: Record<string, string>) => {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== MOVE_CHATS_ENV && name !== MOVED_BY_HAND_ENV));
  const { status, stdout, stderr } = spawnSync('bun', ['run', 'db:migrate'], {
    cwd: DB_PACKAGE, encoding: 'utf8',
    env: { ...inherited, DATABASE_URL: urlOf(`${NAME}_run`), ENCRYPTION_KEY: 'test-encryption-key-32-chars-minimum-required-length', ...env } as NodeJS.ProcessEnv,
  });
  return { status, output: `${stdout}${stderr}` };
};

describe('an upgrade past the check on chats without a page', () => {
  beforeEach(async () => {
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}_run" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${NAME}_run" TEMPLATE "${NAME}"`);
    pool = new Pool({ connectionString: urlOf(`${NAME}_run`) });
    // One chat on no page, and four that are not, each with a summary of the old kind that the move leaves alone.
    await pool.query(`
      INSERT INTO users (id, name, email, "updatedAt") VALUES ('u_ada', 'Ada', 'ada@example.test', now()), ('u_ben', 'Ben', 'ben@example.test', now());
      INSERT INTO drives (id, name, slug, "ownerId", "updatedAt") VALUES ('d_team', 'Team', 'team', 'u_ben', now());
      INSERT INTO pages (id, title, type, content, position, "driveId", "updatedAt") VALUES
        ('p_agent', 'Agent', 'AI_CHAT', '', 0, 'd_team', now()), ('p_old_imago', 'Imago', 'AI_CHAT', '', 1, 'd_team', now());
      INSERT INTO conversations (id, "userId", type, "contextId", "createdAt", "updatedAt", "lastMessageAt")
        SELECT id, person, type, context, now() - interval '1 day', now() - interval '1 day', now() - interval '1 day' FROM (VALUES
          ('c_none', 'u_ada', 'global', NULL), ('c_agent', 'u_ben', 'page', 'p_agent'), ('c_client', 'u_ben', 'client', 'd_team'),
          ('c_no_row', 'u_ben', 'page', 'p_old_imago'), ('c_erased', 'u_ben', 'page', 'p_erased')) chats (id, person, type, context);
      INSERT INTO messages (id, "conversationId", "userId", role, content, "createdAt")
        SELECT 'm_' || id, id, "userId", 'user', 'hello', "createdAt" FROM conversations;
      INSERT INTO conversation_moves ("conversationId", "userId", "targetPageId", "previousIsShared", "runId")
        VALUES ('c_no_row', 'u_ben', 'p_old_imago', false, 'run'), ('c_erased', 'u_ben', 'p_erased', false, 'run');
      INSERT INTO conversation_compactions (conversation_id, source, summary) SELECT id, 'global', 'words of ' || id FROM conversations;
    `);
    return async () => { await pool.end(); };
  });

  it('should move the chat with its summary, remove the ones nothing reads, and leave every message', async () => {
    const before = await texts();
    const { status, output } = upgrade({ [MOVE_CHATS_ENV]: '1' });
    expect(output).toContain('Migrations finished.');
    expect(status).toBe(0);
    expect(await texts()).toEqual(before);
    expect(await rows('SELECT conversation_id AS id, source, summary FROM conversation_compactions')).toEqual([{ id: 'c_none', source: 'page', summary: 'words of c_none' }]);
    expect(await rows(`SELECT p.title, d.kind FROM conversations c JOIN pages p ON p.id = c."contextId" JOIN drives d ON d.id = p."driveId" WHERE c.id = 'c_none'`))
      .toEqual([{ title: 'Imago', kind: 'HOME' }]);
    await expect(pool.query(`UPDATE conversations SET type = 'global' WHERE id = 'c_none'`)).rejects.toMatchObject({ constraint: 'conversations_not_global_chk' });
  }, 120_000);

  it('should stop at the check when a person was to move them, with the reason once and near the end', async () => {
    const { status, output } = upgrade({ [MOVED_BY_HAND_ENV]: 'true' });
    expect(status).toBe(1);
    const reasons = output.match(/^.*Moving chats stopped: .*$/gm) ?? [];
    expect(reasons.at(-1)).toMatch(/^Moving chats stopped: 1 chat\(s\) are on no page\. /);
    // The migration's own text, which is printed with the error, is not taken for a reason.
    expect(reasons.filter((line) => !line.includes('1 chat(s)'))).toEqual([]);
    expect(await rows(`SELECT count(*)::int AS n FROM conversation_compactions`)).toEqual([{ n: 5 }]);
  }, 120_000);
});
