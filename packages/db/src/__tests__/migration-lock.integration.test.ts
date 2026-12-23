/**
 * Two migration runs on one database at the same time (IMX-3.24): for example `tenant-stack.sh
 * upgrade` beside the control plane, or an upgrade repeated while the first one still migrates.
 *
 * Uses its own journal and tables, so it needs any Postgres, migrated or not.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';
import { withMigrationLock } from '../migration-lock';
import { runMigrations } from '../migration-runner';
import { requireDbUrl } from '../test/require-db';

const url = process.env.DATABASE_URL;
requireDbUrl(url, 'DATABASE_URL', 'migration-lock.integration.test.ts');

const JOURNAL = { migrationsSchema: 'imx324_journal', migrationsTable: '__drizzle_migrations' };

// Not idempotent, and slow enough that a second run always meets the first one half-way
const migration = (n: number, statement: string) => ({
  hash: `imx324-migration-${n}`,
  folderMillis: 1720000000000 + n,
  sql: ['SELECT pg_sleep(0.1)', statement],
});
const MIGRATIONS = [
  migration(1, 'CREATE TABLE imx324.applied (n int)'),
  migration(2, 'INSERT INTO imx324.applied VALUES (2)'),
  // The same SQL and hash as the one before, as 0009 has: both must run
  migration(2, 'INSERT INTO imx324.applied VALUES (2)'),
  migration(3, 'INSERT INTO imx324.applied VALUES (3)'),
];

describe.skipIf(!url)('two migration runs at the same time', () => {
  const admin = new Pool({ connectionString: url, max: 1 });
  let pools: Pool[] = [];

  /** A run as a separate process would do it, on its own connection. */
  const run = (migrations = MIGRATIONS) => {
    const log: string[] = [];
    const pool = new Pool({ connectionString: url, max: 1 });
    pools.push(pool);
    const write = (line: string) => { log.push(line); };
    return { log, done: withMigrationLock(pool, write, (client) => runMigrations(drizzle(client), migrations, JOURNAL, write)) };
  };
  const applied = async () => (await admin.query('SELECT n FROM imx324.applied ORDER BY n')).rows.map((r) => r.n);
  const journal = async () => (await admin.query('SELECT hash FROM imx324_journal.__drizzle_migrations ORDER BY id')).rows.map((r) => r.hash);

  const drop = () => admin.query('DROP SCHEMA IF EXISTS imx324 CASCADE; DROP SCHEMA IF EXISTS imx324_journal CASCADE');
  beforeEach(async () => { await drop(); await admin.query('CREATE SCHEMA imx324'); });
  afterEach(async () => { await Promise.all(pools.map((pool) => pool.end())); pools = []; });
  afterAll(async () => { await drop(); await admin.end(); });

  it('should apply every migration once and in order, and let both runs succeed', async () => {
    const runs = [run(), run()];
    await Promise.all(runs.map((r) => r.done));

    expect(await applied()).toEqual([2, 2, 3]);
    expect(await journal()).toEqual(MIGRATIONS.map((m) => m.hash));
    expect(runs.flatMap((r) => r.log).filter((line) => line.includes('Applying'))).toHaveLength(MIGRATIONS.length);
  });

  it('should say when it waits for the other run', async () => {
    const runs = [run(), run()];
    await Promise.all(runs.map((r) => r.done));

    expect(runs.flatMap((r) => r.log).join('\n')).toContain('Another migration run is using this database, waiting for it');
  });

  it('should give up after the time limit, naming the lock, and change nothing', async () => {
    const holder = new Pool({ connectionString: url, max: 1 });
    const waiter = new Pool({ connectionString: url, max: 1 });
    pools.push(holder, waiter);
    const work = vi.fn();
    let finish = () => {};
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const started = vi.fn();
    const holding = withMigrationLock(holder, () => {}, () => { started(); return finished; });
    await vi.waitFor(() => expect(started).toHaveBeenCalled(), { interval: 5 });

    await expect(withMigrationLock(waiter, () => {}, work, 100))
      .rejects.toThrow(/Gave up waiting for the migration lock "pagespace-migrations" after 0.1 s/);
    expect(work).not.toHaveBeenCalled();

    finish();
    await holding;
  });

  it('should not leave its waiting limit on for the migrations themselves', async () => {
    const lockTimeout = async (client: PoolClient) => (await client.query('SHOW lock_timeout')).rows[0].lock_timeout;
    const [a, b] = [new Pool({ connectionString: url, max: 1 }), new Pool({ connectionString: url, max: 1 })];
    pools.push(a, b);

    const seen = await Promise.all([a, b].map((pool) => withMigrationLock(pool, () => {}, lockTimeout)));

    expect(seen).toEqual(['0', '0']);
  });

  it('should make Postgres notice a client machine that vanished', async () => {
    const pool = new Pool({ connectionString: url, max: 1 });
    pools.push(pool);
    const names = ['tcp_keepalives_idle', 'tcp_keepalives_interval', 'tcp_keepalives_count', 'client_connection_check_interval'];

    const { rows } = await withMigrationLock(pool, () => {}, (client) =>
      client.query('SELECT name, setting FROM pg_settings WHERE name = ANY($1)', [names]));

    expect(Object.fromEntries(rows.map((r) => [r.name, r.setting]))).toEqual({
      tcp_keepalives_idle: '30', tcp_keepalives_interval: '10', tcp_keepalives_count: '3', client_connection_check_interval: '10000',
    });
  });

  it('should let the waiting run take over when the process of the other one is killed', async () => {
    const lockModule = fileURLToPath(new URL('../migration-lock.ts', import.meta.url));
    const script = `
      const { Pool } = require('pg');
      const { withMigrationLock } = require(${JSON.stringify(lockModule)});
      withMigrationLock(new Pool({ connectionString: process.env.DATABASE_URL }), () => {}, async () => {
        console.log('holding');
        await new Promise((resolve) => setTimeout(resolve, 60_000));
      });`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=commonjs', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await Promise.race([
        once(child.stdout, 'data'),
        once(child, 'exit').then(() => { throw new Error('the holding process ended early'); }),
      ]);
      const second = run();
      await vi.waitFor(() => expect(second.log.join()).toContain('waiting for it'), { interval: 5 });
      child.kill('SIGKILL');
      await second.done;
    } finally {
      child.kill('SIGKILL');
    }

    expect(await applied()).toEqual([2, 2, 3]);
  });

  it('should let the waiting run take over when the other one fails', async () => {
    const first = run([{ ...MIGRATIONS[0], sql: ['SELECT pg_sleep(0.2)', 'SELECT 1/0'] }]);
    const failed = expect(first.done).rejects.toThrow();
    await vi.waitFor(() => expect(first.log.join()).toContain('Applying'), { interval: 5 });
    const second = run();
    await Promise.all([failed, second.done]);

    expect(await applied()).toEqual([2, 2, 3]);
  });

  it('should let the waiting run take over when the other one loses its connection', async () => {
    const first = run([{ ...MIGRATIONS[0], sql: ['SELECT pg_sleep(30)'] }]);
    const failed = expect(first.done).rejects.toThrow();
    await vi.waitFor(() => expect(first.log.join()).toContain('Applying'), { interval: 5 });
    const second = run();
    await vi.waitFor(() => expect(second.log.join()).toContain('waiting for it'), { interval: 5 });
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(30)' AND datname = current_database()`);
    await Promise.all([failed, second.done]);

    expect(await applied()).toEqual([2, 2, 3]);
  });
});
