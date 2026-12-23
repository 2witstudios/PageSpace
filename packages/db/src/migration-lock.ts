import type { Pool, PoolClient } from 'pg';

/**
 * Runs `work` while no other migration run uses the same database (IMX-3.24): for example
 * `tenant-stack.sh upgrade` beside the control plane, or an upgrade repeated while the first one still
 * migrates. A second run waits, and then finds the first one's migrations applied.
 *
 * The lock covers the whole run, not each migration: the journal knows migrations by hash, and two
 * with the same SQL share one, so a run cannot tell half-way which of them another run applied.
 *
 * `work` must do everything on the client it is given. That connection holds the lock, so if it drops,
 * the work stops with it, and a crash never leaves the lock behind.
 */
export async function withMigrationLock<T>(
  pool: Pick<Pool, 'connect'>,
  log: (message: string) => void,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  // Without a listener a dropped connection ends the process before the failed query is reported
  client.on('error', () => {});
  try {
    const key = `hashtext('pagespace-migrations')`;
    const { rows } = await client.query<{ acquired: boolean }>(`SELECT pg_try_advisory_lock(${key}) AS acquired`);
    if (!rows[0]?.acquired) {
      log('Another migration run is using this database, waiting for it...');
      await client.query(`SELECT pg_advisory_lock(${key})`);
    }
    return await work(client);
  } finally {
    client.release(true); // closes the connection, which releases the lock
  }
}
