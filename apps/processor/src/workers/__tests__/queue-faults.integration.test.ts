/**
 * The real pg-boss against Postgres (#3561): the unit test fakes its queries, so
 * it cannot notice a pg-boss upgrade that changes them.
 */
import PgBoss from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { requireDbUrl } from '@pagespace/db/test/require-db';
import { getPoolForWorker } from '../../db';
import { QueueFaults, superviseQueue } from '../queue-faults';

const url = process.env.DATABASE_URL;
requireDbUrl(url, 'DATABASE_URL', 'queue-faults.integration.test.ts');

const QUEUE = 'queue-faults-test';
const APPLICATION = 'queue-faults-test';
const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
const lines = () => log.warn.mock.calls.map(([line]) => String(line));

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);

let boss: PgBoss;

async function exec(text: string, values?: unknown[]) {
  const client = await getPoolForWorker().connect();
  try {
    return await client.query(text, values);
  } finally {
    client.release();
  }
}

describe.skipIf(!url)('a supervised pg-boss (real Postgres)', () => {
  beforeAll(async () => {
    process.on('unhandledRejection', onUnhandled);
    boss = new PgBoss({ connectionString: url, schema: 'pgboss', application_name: APPLICATION, max: 2, supervise: false, schedule: false });
    superviseQueue(boss, new QueueFaults({ log, alert: vi.fn() }));
    await boss.start();
    await boss.createQueue(QUEUE);
  }, 60_000);

  afterAll(async () => {
    // pg-boss refuses to delete a queue that still has jobs.
    await exec('DELETE FROM pgboss.job WHERE name = $1', [QUEUE]);
    await boss.deleteQueue(QUEUE);
    await boss.stop({ graceful: false });
    process.off('unhandledRejection', onUnhandled);
  });

  it('keeps taking jobs after Postgres drops its connections and refuses a job result', async () => {
    const handled: string[] = [];
    await boss.work<{ name: string }>(QUEUE, { pollingIntervalSeconds: 0.5 }, async ([job]) => {
      handled.push(job.data.name);
      // Postgres cannot store NUL in jsonb, so writing this result fails.
      return job.data.name === 'unstorable' ? { text: '\0' } : {};
    });

    await boss.send(QUEUE, { name: 'unstorable' });
    await vi.waitFor(() => expect(lines().join()).toContain(`recording a ${QUEUE} result failed: 22P05`), { timeout: 10_000 });

    const { rows } = await exec('SELECT pg_terminate_backend(pid) AS ended FROM pg_stat_activity WHERE application_name = $1', [APPLICATION]);
    expect(rows.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(lines().join()).toContain('57P01'), { timeout: 10_000 });

    await vi.waitFor(async () => { await boss.send(QUEUE, { name: 'after' }); }, { timeout: 10_000 });
    await vi.waitFor(() => expect(handled).toContain('after'), { timeout: 10_000 });
    expect(unhandled).toEqual([]);
  }, 60_000);

  it('notices when jobs cannot be fetched, which pg-boss swallows', async () => {
    log.warn.mockClear();
    await exec('ALTER TABLE pgboss.job RENAME COLUMN start_after TO start_after_gone');
    try {
      await expect(boss.fetch(QUEUE, { batchSize: 1 })).resolves.toEqual([]);
    } finally {
      await exec('ALTER TABLE pgboss.job RENAME COLUMN start_after_gone TO start_after');
    }
    expect(lines().join()).toContain(`fetching ${QUEUE} jobs failed: 42703`);
  }, 60_000);
});
