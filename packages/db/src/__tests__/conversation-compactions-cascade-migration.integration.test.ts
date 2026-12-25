/**
 * Migration 0418: a chat's summary goes with the chat's row, and the summaries
 * whose chat is already gone are removed first.
 *
 * Runs against a REAL Postgres: a scratch database is migrated to the schema
 * just before 0418 and kept as a TEMPLATE; each scenario copies it, seeds
 * summaries and watches the migration run. The app's own database is not touched.
 *
 * Run with:
 *     DATABASE_URL=... bun run --filter '@pagespace/db' test:integration -- src/__tests__/conversation-compactions-cascade-migration.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { runMigrations } from '../migration-runner';
import { dbSkipExplicitlyAllowed, requireDbUrl } from '../test/require-db';

const SUITE = 'conversation-compactions-cascade-migration.integration.test.ts';
const MIGRATIONS_DIR = path.resolve(__dirname, '../../drizzle');
const TAG = '0418_flat_synch';
const JOURNAL = { migrationsSchema: 'drizzle', migrationsTable: '__drizzle_migrations' };

const DATABASE_URL = process.env.DATABASE_URL;
requireDbUrl(DATABASE_URL, 'DATABASE_URL', SUITE);

const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8')) as {
  entries: Array<{ tag: string }>;
};
/** Position in the journal, not the file prefix: the two diverged earlier. */
const position = journal.entries.findIndex((entry) => entry.tag === TAG);
const allMigrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR });

const suffix = `${process.pid}_${Date.now().toString(36)}`;
const TEMPLATE_DB = `psx_sumcascade_tmpl_${suffix}`;
const createdDatabases: string[] = [];
let adminPool: Pool;

function openPool(database: string): Pool {
  const url = new URL(DATABASE_URL as string);
  url.pathname = `/${database}`;
  const pool = new Pool({ connectionString: url.toString(), max: 2 });
  pool.on('error', () => {});
  return pool;
}

/** Chats of every kind, in use and in the trash, each with a summary; and summaries whose chat has no row. */
async function withScenario(name: string, run: (pool: Pool) => Promise<void>): Promise<void> {
  const database = `psx_sumcascade_${name}_${suffix}`;
  await adminPool.query(`CREATE DATABASE "${database}" TEMPLATE "${TEMPLATE_DB}"`);
  createdDatabases.push(database);
  const pool = openPool(database);
  try {
    await pool.query(`
      INSERT INTO users (id, name, email) VALUES ('u_ada', 'Ada', 'ada@example.test');
      INSERT INTO conversations (id, "userId", type, "contextId", "isActive", "updatedAt") VALUES
        ('c_global', 'u_ada', 'global', NULL, true, now()),
        ('c_page', 'u_ada', 'page', 'p_gone', true, now()),
        ('c_client', 'u_ada', 'client', 'd_gone', true, now()),
        ('c_trashed', 'u_ada', 'page', 'p_gone', false, now()),
        ('c_empty', 'u_ada', 'global', NULL, true, now());
      INSERT INTO conversation_compactions (conversation_id, source, page_id, summary) VALUES
        ('c_global', 'global', NULL, 'kept'),
        ('c_page', 'page', 'p_gone', 'kept'),
        ('c_page', 'global', NULL, 'kept, the other source'),
        ('c_client', 'page', NULL, 'kept'),
        ('c_trashed', 'page', 'p_gone', 'kept'),
        ('c_missing_1', 'page', 'p_gone', 'removed'),
        ('c_missing_2', 'global', NULL, 'removed');
    `);
    await run(pool);
  } finally {
    await pool.end();
  }
}

const migrate = (pool: Pool) => runMigrations(drizzle(pool), allMigrations.slice(0, position + 1), JOURNAL);
/** Every column, so "untouched" means the whole row. */
const rows = async (pool: Pool): Promise<Array<Record<string, unknown>>> =>
  (await pool.query(`SELECT * FROM conversation_compactions ORDER BY conversation_id, source`)).rows;

describe.skipIf(dbSkipExplicitlyAllowed() && !DATABASE_URL)('0418 — a summary goes with its chat', () => {
  beforeAll(async () => {
    expect(position).toBeGreaterThan(0);
    adminPool = new Pool({ connectionString: DATABASE_URL, max: 1 });
    adminPool.on('error', () => {});
    await adminPool.query(`CREATE DATABASE "${TEMPLATE_DB}"`);
    createdDatabases.push(TEMPLATE_DB);
    // A template with open connections cannot be copied, so this pool closes.
    const template = openPool(TEMPLATE_DB);
    try {
      await runMigrations(drizzle(template), allMigrations.slice(0, position), JOURNAL);
    } finally {
      await template.end();
    }
  }, 600_000);

  afterAll(async () => {
    if (!adminPool) return;
    for (const name of [...createdDatabases].reverse()) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
    }
    await adminPool.end();
  }, 120_000);

  it('should remove exactly the summaries without a chat, and leave every other row as it was', async () => {
    await withScenario('cleans', async (pool) => {
      const before = await rows(pool);

      await migrate(pool);

      const after = await rows(pool);
      expect(after).toEqual(before.filter((row) => !String(row.conversation_id).startsWith('c_missing')));
      expect(after).toHaveLength(5);
    });
  }, 120_000);

  it('should then take a summary with its chat, whichever way the row is deleted, and accept none without one', async () => {
    await withScenario('cascades', async (pool) => {
      await migrate(pool);

      await pool.query(`DELETE FROM conversations WHERE id = 'c_page'`);
      expect((await rows(pool)).map((row) => row.conversation_id)).toEqual(['c_client', 'c_global', 'c_trashed']);
      await expect(pool.query(`INSERT INTO conversation_compactions (conversation_id, source) VALUES ('c_page', 'page')`))
        .rejects.toMatchObject({ code: '23503' });

      await pool.query(`DELETE FROM users WHERE id = 'u_ada'`);
      expect(await rows(pool)).toEqual([]);
    });
  }, 120_000);

  it('should stop and change nothing when a summary that has a chat would be lost', async () => {
    await withScenario('guards', async (pool) => {
      // Stand-in for anything that would make the delete reach too far.
      await pool.query(`
        CREATE FUNCTION take_one_more() RETURNS trigger LANGUAGE plpgsql AS $f$
        BEGIN DELETE FROM conversation_compactions WHERE conversation_id = 'c_global'; RETURN NULL; END $f$;
        CREATE TRIGGER take_one_more AFTER DELETE ON conversation_compactions
          FOR EACH STATEMENT WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION take_one_more();
      `);
      const before = await rows(pool);

      const failure: unknown = await migrate(pool).then(() => null, (error: unknown) => error);

      const reported = failure instanceof Error ? `${failure.message}\n${String((failure as { cause?: unknown }).cause ?? '')}` : '';
      expect(reported).toContain('expected to keep 5 and remove 2, but kept 4');
      expect(await rows(pool)).toEqual(before);
      expect((await pool.query(`SELECT 1 FROM pg_constraint WHERE conname LIKE 'conversation_compactions%_fk'`)).rowCount).toBe(0);
    });
  }, 120_000);

  it('should wait for a chat that is being created, so its summary is kept', async () => {
    await withScenario('waits', async (pool) => {
      const writer = await pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query(`INSERT INTO conversations (id, "userId", type, "updatedAt") VALUES ('c_new', 'u_ada', 'global', now())`);
        await writer.query(`INSERT INTO conversation_compactions (conversation_id, source, summary) VALUES ('c_new', 'global', 'kept')`);
        const migrating = migrate(pool);
        await expect.poll(async () =>
          (await adminPool.query(`SELECT 1 FROM pg_stat_activity WHERE datname LIKE 'psx_sumcascade_waits_%' AND wait_event_type = 'Lock'`)).rowCount,
        { timeout: 20_000 }).toBe(1);
        await writer.query('COMMIT');
        await migrating;
      } finally {
        writer.release();
      }
      expect((await rows(pool)).map((row) => row.conversation_id)).toContain('c_new');
    });
  }, 120_000);

  it('should give up after 15 seconds behind a long write, change nothing, and succeed when run again', async () => {
    await withScenario('gives_up', async (pool) => {
      const before = await rows(pool);
      const writer = await pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query(`UPDATE conversations SET title = 'long' WHERE id = 'c_global'`);
        const started = Date.now();

        const failure: unknown = await migrate(pool).then(() => null, (error: unknown) => error);

        const cause = failure instanceof Error ? ((failure as { cause?: unknown }).cause ?? failure) : null;
        expect(cause).toMatchObject({ code: '55P03' });
        expect(Date.now() - started).toBeGreaterThan(14_000);
        await writer.query('COMMIT');
      } finally {
        writer.release();
      }
      expect(await rows(pool)).toEqual(before);

      await migrate(pool);
      expect(await rows(pool)).toHaveLength(5);
    });
  }, 120_000);
});
