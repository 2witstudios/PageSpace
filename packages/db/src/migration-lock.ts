import type { Pool, PoolClient } from 'pg';

const LOCK_NAME = 'pagespace-migrations';

/**
 * Real deploys migrate in about 3 minutes. scripts/deploy/run-fly-migration.sh gives up after 15, so
 * this has to be shorter for its message to be seen (scripts/fly-migration-diagnostics.sh prints it).
 */
const MAX_WAIT_MS = 10 * 60_000;

/**
 * Without these, Postgres keeps the session of a machine that vanished, and with it the lock, until TCP
 * gives up, by default after hours. With them it notices within about a minute, also during a statement.
 */
const NOTICE_LOST_CLIENT = `
  SET tcp_keepalives_idle = 30; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3;
  SET tcp_user_timeout = '60s'; SET client_connection_check_interval = '10s'`;

const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Runs `work` while no other migration run uses the same database (IMX-3.24): for example
 * `tenant-stack.sh upgrade` beside the control plane, or an upgrade repeated while the first one still
 * migrates. A second run waits, and then finds the first one's migrations applied.
 *
 * The lock covers the whole run, not each migration: the journal knows migrations by hash, and two
 * with the same SQL share one, so a run cannot tell half-way which of them another run applied.
 *
 * `work` must do everything on the client it is given, but for the move of chats (chat-move-gate.ts): that is a process
 * with connections of its own. It is safe without this lock, only slower beside another, since each chat is moved in one
 * transaction under locks of its own. If this connection drops meanwhile, the next migration fails and nothing after
 * the move is run.
 *
 * The client's connection holds the lock, so if it drops, the work stops with it, and a crash never leaves the lock
 * behind. It has to be a direct connection: a transaction pooler would hand the lock's session to someone else.
 * `withBlockingAdvisoryLock` does not fit here, because it keeps the connection holding the lock to itself.
 */
export async function withMigrationLock<T>(
  pool: Pick<Pool, 'connect'>,
  log: (message: string) => void,
  work: (client: PoolClient) => Promise<T>,
  maxWaitMs = MAX_WAIT_MS,
): Promise<T> {
  const client = await pool.connect();
  // Without a listener a dropped connection ends the process before the failed query is reported.
  // Between two queries only this event says why it dropped.
  client.on('error', (error) => log(`Lost the database connection: ${error.message}`));
  try {
    await client.query(NOTICE_LOST_CLIENT);
    const key = `hashtext('${LOCK_NAME}')`;
    const { rows } = await client.query<{ acquired: boolean }>(`SELECT pg_try_advisory_lock(${key}) AS acquired`);
    if (!rows[0]?.acquired) {
      log('Another migration run is using this database, waiting for it...');
      await client.query(`SET lock_timeout = ${maxWaitMs}`);
      try {
        await client.query(`SELECT pg_advisory_lock(${key})`);
      } catch (error) {
        if ((error as { code?: string }).code !== LOCK_NOT_AVAILABLE) throw error;
        throw new Error(
          `Gave up waiting for the migration lock "${LOCK_NAME}" after ${maxWaitMs / 1000} s: another migration ` +
          'run on this database still holds it. This step changed nothing. Run it again once that one has ended.',
        );
      }
      await client.query('RESET lock_timeout'); // the migrations themselves run without one
    }
    return await work(client);
  } finally {
    client.release(true); // closes the connection, which releases the lock
  }
}
