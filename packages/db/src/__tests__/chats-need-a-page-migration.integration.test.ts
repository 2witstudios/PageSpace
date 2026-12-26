/**
 * Migration 0422: the database takes no chat without a page any more, and stops, saying what to do, while one is left.
 *
 * Runs against a REAL Postgres: a scratch database is migrated to the schema just before it and kept as a TEMPLATE; each
 * scenario copies it. The app's own database is not touched. Requires DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { CHAT_MOVE_GATE } from '../chat-move-gate';
import { runMigrations } from '../migration-runner';
import { dbSkipExplicitlyAllowed, requireDbUrl } from '../test/require-db';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../drizzle');
const JOURNAL = { migrationsSchema: 'drizzle', migrationsTable: '__drizzle_migrations' };
const DATABASE_URL = process.env.DATABASE_URL;
requireDbUrl(DATABASE_URL, 'DATABASE_URL', 'chats-need-a-page-migration.integration.test.ts');

const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> };
const position = journal.entries.findIndex((entry) => entry.tag === CHAT_MOVE_GATE.before);
const allMigrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR });

const suffix = `${process.pid}_${Date.now().toString(36)}`;
const TEMPLATE_DB = `psx_needpage_tmpl_${suffix}`;
const created: string[] = [];
let admin: Pool;

function openPool(database: string): Pool {
  const url = new URL(DATABASE_URL as string);
  url.pathname = `/${database}`;
  const pool = new Pool({ connectionString: url.toString(), max: 2 });
  pool.on('error', () => {});
  return pool;
}

/**
 * Chats that are all on a page or an API chat, each with a message. Every one but the first has a summary of the old kind
 * with words in it: on another agent's page, an API chat, a moved chat whose person's Imago row is gone, and one whose
 * page is erased. None of those pages is a row here, which is what the last two come down to for this migration.
 */
async function withScenario(name: string, run: (pool: Pool) => Promise<void>): Promise<void> {
  const database = `psx_needpage_${name}_${suffix}`;
  await admin.query(`CREATE DATABASE "${database}" TEMPLATE "${TEMPLATE_DB}"`);
  created.push(database);
  const pool = openPool(database);
  try {
    await pool.query(`
      INSERT INTO users (id, name, email) VALUES ('u_ada', 'Ada', 'ada@example.test');
      INSERT INTO conversations (id, "userId", type, "contextId", "isActive", "updatedAt") VALUES
        ('c_moved', 'u_ada', 'page', 'p_imago', true, now()),
        ('c_trashed', 'u_ada', 'page', 'p_imago', false, now()),
        ('c_client', 'u_ada', 'client', 'd_one', true, now()),
        ('c_agent', 'u_ada', 'page', 'p_agent', true, now()),
        ('c_no_row', 'u_ada', 'page', 'p_imago', true, now()),
        ('c_erased', 'u_ada', 'page', 'p_erased', true, now());
      INSERT INTO conversation_moves ("conversationId", "userId", "targetPageId", "previousIsShared", "runId") VALUES
        ('c_no_row', 'u_ada', 'p_imago', false, 'run'), ('c_erased', 'u_ada', 'p_erased', false, 'run');
      INSERT INTO messages (id, "conversationId", role, content) SELECT 'm_' || id, id, 'user', 'hello' FROM conversations;
      INSERT INTO conversation_compactions (conversation_id, source, page_id, summary) VALUES
        ('c_moved', 'page', 'p_imago', 'kept'),
        ('c_moved', 'global', NULL, ''),
        ('c_trashed', 'global', NULL, ''),
        ('c_client', 'page', NULL, 'kept too'),
        ('c_client', 'global', NULL, 'words'),
        ('c_agent', 'global', NULL, 'words'),
        ('c_no_row', 'global', NULL, 'words'),
        ('c_erased', 'global', NULL, 'words');
    `);
    await run(pool);
  } finally {
    await pool.end();
  }
}

const migrate = (pool: Pool) => runMigrations(drizzle(pool), allMigrations.slice(0, position + 1), JOURNAL);
const everything = async (pool: Pool) => [
  (await pool.query('SELECT * FROM conversations ORDER BY id')).rows,
  (await pool.query('SELECT * FROM conversation_compactions ORDER BY conversation_id, source')).rows,
  (await pool.query('SELECT * FROM messages ORDER BY id')).rows,
  (await pool.query(`SELECT conname FROM pg_constraint WHERE conrelid IN ('conversations'::regclass, 'conversation_compactions'::regclass) ORDER BY conname`)).rows,
];
/** The database's own words, from the error the runner gives. */
const refusal = async (pool: Pool): Promise<string> => {
  const error: unknown = await migrate(pool).then(() => null, (reason: unknown) => reason);
  const cause = (error as { cause?: unknown } | null)?.cause ?? error;
  return cause instanceof Error ? cause.message : '';
};

describe.skipIf(dbSkipExplicitlyAllowed() && !DATABASE_URL)('0422: every chat is on a page', () => {
  beforeAll(async () => {
    expect(position).toBeGreaterThan(0);
    admin = new Pool({ connectionString: DATABASE_URL, max: 1 });
    admin.on('error', () => {});
    await admin.query(`CREATE DATABASE "${TEMPLATE_DB}"`);
    created.push(TEMPLATE_DB);
    const template = openPool(TEMPLATE_DB);
    try {
      await runMigrations(drizzle(template), allMigrations.slice(0, position), JOURNAL);
    } finally {
      await template.end();
    }
  }, 600_000);

  afterAll(async () => {
    if (!admin) return;
    for (const name of [...created].reverse()) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
    await admin.end();
  }, 120_000);

  it('should remove every summary of the old kind, with or without words, keep all else, and take none without a page from then on', async () => {
    await withScenario('goes', async (pool) => {
      const [chats, summaries, texts] = await everything(pool);
      await migrate(pool);
      const after = await everything(pool);
      expect(after[0]).toEqual(chats);
      expect(after[1]).toEqual(summaries.filter((row) => row.source === 'page'));
      expect(after[1]).toHaveLength(2);
      expect(after[2]).toEqual(texts);
      expect(texts).toHaveLength(6);

      await expect(pool.query(`INSERT INTO conversations (id, "userId", type, "updatedAt") VALUES ('c_new', 'u_ada', 'global', now())`))
        .rejects.toMatchObject({ constraint: 'conversations_not_global_chk' });
      await expect(pool.query(`UPDATE conversations SET type = 'global' WHERE id = 'c_moved'`)).rejects.toMatchObject({ code: '23514' });
      await expect(pool.query(`INSERT INTO conversation_compactions (conversation_id, source) VALUES ('c_moved', 'global')`))
        .rejects.toMatchObject({ constraint: 'conversation_compactions_source_chk' });
    });
  }, 120_000);

  it.each([
    ['a chat on no page', 'left', `INSERT INTO conversations (id, "userId", type, "updatedAt") VALUES ('c_left', 'u_ada', 'global', now())`, '1 chat(s) are on no page.'],
    ['one in the trash', 'trash', `INSERT INTO conversations (id, "userId", type, "isActive", "updatedAt") VALUES ('c_left', 'u_ada', 'global', false, now())`, '1 chat(s) are on no page.'],
  ])('should stop at %s, change nothing, and say in one line how to move it', async (_what, name, seed, counts) => {
    await withScenario(name, async (pool) => {
      await pool.query(seed);
      const before = await everything(pool);
      const message = await refusal(pool);
      expect(message).toMatch(/^Moving chats stopped: [^\n]*MOVE_CHATS_DURING_MIGRATE=1 bun run db:migrate[^\n]*UPGRADE\.md\.$/);
      expect(message).toContain(counts);
      expect(message).not.toContain('c_left');
      expect(await everything(pool)).toEqual(before);
    });
  }, 120_000);

  const waiting = (name: string) => async () =>
    (await admin.query(`SELECT 1 FROM pg_stat_activity WHERE datname LIKE $1 AND wait_event_type = 'Lock'`, [`psx_needpage_${name}_%`])).rowCount;

  it('should wait for a chat that is being written, and stop if that one is on no page', async () => {
    await withScenario('waits', async (pool) => {
      const writer = await pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query(`INSERT INTO conversations (id, "userId", type, "updatedAt") VALUES ('c_late', 'u_ada', 'global', now())`);
        const stopped = refusal(pool);
        await expect.poll(waiting('waits'), { timeout: 14_000 }).toBe(1);
        await writer.query('COMMIT');
        expect(await stopped).toContain('1 chat(s) are on no page');
      } finally {
        writer.release();
      }
    });
  }, 120_000);

  /** Something that reads the second table meanwhile, as a backup does, so that a try gets one lock and waits for the other. */
  async function whileRead(pool: Pool, during: () => Promise<void>): Promise<void> {
    const reader = await pool.connect();
    try {
      await reader.query('BEGIN');
      await reader.query('SELECT 1 FROM conversation_compactions');
      await during();
    } finally {
      await reader.query('ROLLBACK');
      reader.release();
    }
  }
  /** A read as the app does it, which gives up after 5 seconds. */
  async function readAsApp(name: string): Promise<number> {
    const app = openPool(created.find((database) => database.startsWith(`psx_needpage_${name}_`)) as string);
    const started = Date.now();
    try {
      await app.query("SET lock_timeout = '5s'; SELECT 1 FROM conversations");
      return Date.now() - started;
    } finally {
      await app.end();
    }
  }

  it('should try again while a backup reads the tables, let the chats go on meanwhile, and succeed once it is done', async () => {
    await withScenario('backup', async (pool) => {
      let migrated: Promise<void> | undefined;
      await whileRead(pool, async () => {
        migrated = migrate(pool);
        migrated.catch(() => {});
        await expect.poll(waiting('backup'), { timeout: 10_000 }).toBe(1);
        // Behind the first try, which has the lock on the chats; let through when that try gives it back.
        expect(await readAsApp('backup')).toBeLessThan(4_000);
        // In the pause no lock is held.
        expect(await readAsApp('backup')).toBeLessThan(500);
      });
      await migrated;
      expect((await everything(pool))[1]).toHaveLength(2);
    });
  }, 120_000);

  it('should give up after some tries with nothing changed, and say what to do', async () => {
    await withScenario('gives_up', async (pool) => {
      const before = await everything(pool);
      await whileRead(pool, async () => {
        expect(await refusal(pool)).toMatch(/^Moving chats stopped: the tables of the chats are in use, by a backup [^\n]*UPGRADE\.md\.$/);
      });
      expect(await everything(pool)).toEqual(before);
    });
  }, 120_000);
});
