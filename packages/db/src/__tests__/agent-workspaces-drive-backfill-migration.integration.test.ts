/**
 * Migration 0411 (IMX-5.0) — every `agent_workspaces` row gets a drive.
 * ADR 0007 §6 step 2, ADR 0013 §5.
 *
 * Runs against a REAL Postgres: a scratch database is migrated to the schema
 * just before 0411 and kept as a TEMPLATE; each scenario copies it, seeds a
 * corpus and watches the migration run. The app's own database is not touched.
 *
 * Run with:
 *     DATABASE_URL=... bun run --filter '@pagespace/db' test:integration -- src/__tests__/agent-workspaces-drive-backfill-migration.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { runMigrations } from '../migration-runner';
import { dbSkipExplicitlyAllowed, requireDbUrl } from '../test/require-db';

const SUITE = 'agent-workspaces-drive-backfill-migration.integration.test.ts';
const MIGRATIONS_DIR = path.resolve(__dirname, '../../drizzle');
const TAG = '0411_agent_workspaces_drive_backfill';
const CHECK = 'agent_workspaces_drive_id_not_null_check';
const JOURNAL = { migrationsSchema: 'drizzle', migrationsTable: '__drizzle_migrations' };

const DATABASE_URL = process.env.DATABASE_URL;
requireDbUrl(DATABASE_URL, 'DATABASE_URL', SUITE);

const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, `${TAG}.sql`), 'utf8');
const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8')) as {
  entries: Array<{ tag: string }>;
};
/** Position in the journal, not the file prefix: the two diverged before 0411. */
const position = journal.entries.findIndex((entry) => entry.tag === TAG);
const allMigrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR });

const suffix = `${process.pid}_${Date.now().toString(36)}`;
const TEMPLATE_DB = `psx_wsdrive_tmpl_${suffix}`;
const createdDatabases: string[] = [];
let adminPool: Pool;

function openPool(database: string): Pool {
  const url = new URL(DATABASE_URL as string);
  url.pathname = `/${database}`;
  const pool = new Pool({ connectionString: url.toString(), max: 1 });
  // Teardown-race guard — see `workspace-state-drop-migration.test.ts`.
  pool.on('error', () => {});
  return pool;
}

/** Every message on an error's cause chain — drizzle wraps driver errors. */
function errorChain(error: unknown): string {
  const parts: string[] = [];
  for (let current = error; current instanceof Error; current = (current as { cause?: unknown }).cause) parts.push(current.message);
  return parts.join('\n');
}

async function withScenario(name: string, run: (pool: Pool, database: string) => Promise<void>): Promise<void> {
  const database = `psx_wsdrive_${name}_${suffix}`;
  await adminPool.query(`CREATE DATABASE "${database}" TEMPLATE "${TEMPLATE_DB}"`);
  createdDatabases.push(database);
  const pool = openPool(database);
  try {
    // u_ada and u_bo have a Home drive; u_cy owns only an ordinary drive.
    await pool.query(`
      INSERT INTO users (id, name, email) VALUES
        ('u_ada', 'Ada', 'ada@example.test'), ('u_bo', 'Bo', 'bo@example.test'), ('u_cy', 'Cy', 'cy@example.test');
      INSERT INTO drives (id, name, slug, "ownerId", kind, "updatedAt") VALUES
        ('d_ada_home', 'Home', 'home', 'u_ada', 'HOME', now()),
        ('d_ada_team', 'Team', 'team', 'u_ada', 'STANDARD', now()),
        ('d_bo_home', 'Home', 'home', 'u_bo', 'HOME', now()),
        ('d_cy_team', 'Team', 'team', 'u_cy', 'STANDARD', now());
    `);
    await run(pool, database);
  } finally {
    await pool.end();
  }
}

async function seedWorkspace(pool: Pool, id: string, ownerId: string, driveId: string | null): Promise<void> {
  await pool.query(
    `INSERT INTO agent_workspaces (id, "ownerId", "driveId", name, "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $1, '2026-01-01', '2026-01-02')`,
    [id, ownerId, driveId],
  );
}

const migrate = (pool: Pool) => runMigrations(drizzle(pool), allMigrations.slice(0, position + 1), JOURNAL);

/** The whole file again, as an operator re-applying it by hand would. */
const replay = (pool: Pool) => pool.query(migrationSql);

/** Every column, so "untouched" means the whole row. */
async function rows(pool: Pool): Promise<Array<Record<string, unknown>>> {
  return (await pool.query(`SELECT * FROM agent_workspaces ORDER BY id`)).rows;
}

async function driveByWorkspace(pool: Pool): Promise<Record<string, unknown>> {
  return Object.fromEntries((await rows(pool)).map((row) => [row.id, row.driveId]));
}

async function checkState(pool: Pool): Promise<Array<{ convalidated: boolean }>> {
  return (await pool.query(`SELECT convalidated FROM pg_constraint WHERE conname = '${CHECK}'`)).rows;
}

describe.skipIf(dbSkipExplicitlyAllowed() && !DATABASE_URL)('0411 — agent_workspaces drive backfill', () => {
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

  it("given null-drive rows, should move each to its OWN owner's Home drive and change nothing else", async () => {
    await withScenario('moves', async (pool) => {
      await seedWorkspace(pool, 'w_ada_1', 'u_ada', null);
      await seedWorkspace(pool, 'w_ada_2', 'u_ada', null);
      await seedWorkspace(pool, 'w_bo', 'u_bo', null);
      const before = await rows(pool);

      await migrate(pool);

      const homes: Record<string, string> = { u_ada: 'd_ada_home', u_bo: 'd_bo_home' };
      expect(await rows(pool)).toEqual(before.map((row) => ({ ...row, driveId: homes[row.ownerId as string] })));
    });
  }, 120_000);

  it('given rows that already have a drive, should leave them untouched — even when the owner has no Home drive', async () => {
    await withScenario('untouched', async (pool) => {
      await seedWorkspace(pool, 'w_ada_team', 'u_ada', 'd_ada_team');
      await seedWorkspace(pool, 'w_bo_in_ada_team', 'u_bo', 'd_ada_team');
      await seedWorkspace(pool, 'w_cy_team', 'u_cy', 'd_cy_team');
      const before = await rows(pool);

      await migrate(pool);

      expect(await rows(pool)).toEqual(before);
    });
  }, 120_000);

  it('given it is applied again, should change nothing', async () => {
    await withScenario('idempotent', async (pool) => {
      await seedWorkspace(pool, 'w_ada', 'u_ada', null);
      await migrate(pool);
      const after = await rows(pool);

      await replay(pool);

      expect(await rows(pool)).toEqual(after);
      expect(await checkState(pool)).toEqual([{ convalidated: false }]);
    });
  }, 120_000);

  it('given an owner with no Home drive, should raise naming the rows and the repair, and roll back every row', async () => {
    await withScenario('raises', async (pool) => {
      await seedWorkspace(pool, 'w_ada', 'u_ada', null);
      await seedWorkspace(pool, 'w_cy', 'u_cy', null);

      const reported = errorChain(await migrate(pool).then(() => null, (error: unknown) => error));

      expect(reported).toMatch(/1 agent_workspaces row\(s\) across 1 owner\(s\)/);
      expect(reported).toContain('w_cy (owner u_cy)');
      expect(reported).not.toContain('w_ada');
      expect(reported).toContain('backfill-imago-agents.ts');
      expect(await driveByWorkspace(pool)).toEqual({ w_ada: null, w_cy: null });
      expect(await checkState(pool)).toEqual([]);
    });
  }, 120_000);

  it('given the missing Home drive is provisioned after a failure, should succeed when run again', async () => {
    await withScenario('retry', async (pool) => {
      await seedWorkspace(pool, 'w_cy', 'u_cy', null);
      await expect(migrate(pool)).rejects.toThrow();

      await pool.query(
        `INSERT INTO drives (id, name, slug, "ownerId", kind, "updatedAt") VALUES ('d_cy_home', 'Home', 'home', 'u_cy', 'HOME', now())`,
      );
      await migrate(pool);

      expect(await driveByWorkspace(pool)).toEqual({ w_cy: 'd_cy_home' });
    });
  }, 120_000);

  it('should add the check NOT VALID, and refuse a null drive on insert and on update from then on', async () => {
    await withScenario('check', async (pool) => {
      await seedWorkspace(pool, 'w_ada', 'u_ada', 'd_ada_team');
      await migrate(pool);

      expect(await checkState(pool)).toEqual([{ convalidated: false }]);
      await expect(seedWorkspace(pool, 'w_null', 'u_ada', null)).rejects.toThrow(CHECK);
      await expect(pool.query(`UPDATE agent_workspaces SET "driveId" = NULL WHERE id = 'w_ada'`)).rejects.toThrow(CHECK);
    });
  }, 120_000);

  it('given the app is mid-write when it runs, should wait, then move the row that write committed', async () => {
    // Without the lock up front the backfill cannot see the uncommitted row,
    // counts zero nulls, and only then waits, at ADD CONSTRAINT. The null row
    // commits and NOT VALID never looks at it.
    await withScenario('concurrent', async (pool, database) => {
      const app = openPool(database);
      try {
        await app.query('BEGIN');
        await seedWorkspace(app, 'w_inflight', 'u_ada', null);

        const migrating = migrate(pool);
        const waiting = async () =>
          (await adminPool.query(
            `SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`,
            [database],
          )).rows.length;
        await expect.poll(waiting, { timeout: 30_000 }).toBe(1);
        await app.query('COMMIT');
        await migrating;

        expect(await driveByWorkspace(pool)).toEqual({ w_inflight: 'd_ada_home' });
      } finally {
        await app.end();
      }
    });
  }, 120_000);
});
