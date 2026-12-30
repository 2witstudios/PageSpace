/**
 * Reads pg-boss's own table, so it runs against the real one: a pg-boss upgrade
 * that changes it would go unnoticed otherwise.
 */
import PgBoss from 'pg-boss';
import { createId } from '@paralleldrive/cuid2';
import { requireDbUrl } from '@pagespace/db/test/require-db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPoolForWorker } from '../../db';
import { uploadsWaitingInQueue } from '../verify-large-upload';

// Importing it starts the whole server.
vi.mock('../../server', () => ({}));

const url = process.env.DATABASE_URL;
requireDbUrl(url, 'DATABASE_URL', 'verify-large-upload.integration.test.ts');

const QUEUE = 'verify-large-upload';
const [waiting, retrying, active, none] = [createId(), createId(), createId(), createId()];
let boss: PgBoss;

describe.skipIf(!url)('uploadsWaitingInQueue (real pg-boss)', () => {
  beforeAll(async () => {
    boss = new PgBoss({ connectionString: url, schema: 'pgboss', max: 2, supervise: false, schedule: false });
    await boss.start();
    await boss.createQueue(QUEUE);
  }, 60_000);

  afterAll(async () => {
    await getPoolForWorker().query(`DELETE FROM pgboss.job WHERE name = $1 AND data->>'uploadId' = ANY($2::text[])`, [QUEUE, [waiting, retrying, active]]);
    await boss.stop({ graceful: false });
  });

  it('finds the uploads whose job waits, first time or again, but not one a worker had', async () => {
    for (const uploadId of [waiting, retrying, active]) await boss.send(QUEUE, { uploadId });
    for (const [uploadId, state] of [[retrying, 'retry'], [active, 'active']]) {
      await getPoolForWorker().query(`UPDATE pgboss.job SET state = $1 WHERE name = $2 AND data->>'uploadId' = $3`, [state, QUEUE, uploadId]);
    }
    expect(await uploadsWaitingInQueue([waiting, retrying, active, none])).toEqual(new Set([waiting, retrying]));
    expect(await uploadsWaitingInQueue([])).toEqual(new Set());
  });
});
