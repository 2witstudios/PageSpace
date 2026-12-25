// @vitest-environment node
/**
 * An admin queues an erasure again whose retries have run out — REAL Postgres, the real route. Faked: the admin's
 * session, the processor's queue and the publish bucket.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { users } from '@pagespace/db/schema/auth';
import { organizations } from '@pagespace/db/schema/organizations';
import { dataSubjectRequests } from '@pagespace/db/schema/data-subject-requests';

const calls = vi.hoisted(() => ({ order: [] as string[], queueDown: false }));

vi.mock('@/lib/auth', () => ({
  withAdminAuth: (handler: (admin: { id: string }, request: Request) => Promise<Response>) => (request: Request) => handler({ id: 'admin' }, request),
}));
vi.mock('@/lib/erasure/enqueue', () => ({
  enqueueAccountErasure: async ({ requestId }: { requestId: string }) => {
    if (calls.queueDown) throw new Error('processor down');
    calls.order.push(`queue ${requestId}`);
    return `job-${calls.order.length}`;
  },
}));
vi.mock('@/lib/erasure/clear-sites', () => ({
  clearSitesAtLodging: async (requestId: string, _userId: string, { forceDelete }: { forceDelete: boolean }) => {
    calls.order.push(`clear ${requestId} ${forceDelete}`);
  },
}));
vi.mock('@/lib/erasure/request-erasure', () => ({
  lodgeAndEnqueueErasure: async () => { throw new Error('a second request was lodged'); },
}));

import { dataSubjectRequestRepository } from '@pagespace/lib/repositories/data-subject-request-repository';
import { POST } from '../erasure/route';

const HOUR = 60 * 60 * 1000;
let userId: string;

beforeAll(async () => {
  try {
    await db.select({ id: users.id }).from(users).limit(1);
  } catch (error) {
    requireDb('requeue-erasure.integration.test.ts', error);
  }
});

beforeEach(async () => {
  calls.order = [];
  calls.queueDown = false;
  userId = (await factories.createUser()).id;
});

afterEach(async () => {
  await db.delete(dataSubjectRequests).where(eq(dataSubjectRequests.userId, userId));
  await db.delete(organizations).where(eq(organizations.ownerId, userId));
  await db.delete(users).where(inArray(users.id, [userId]));
});

type Row = typeof dataSubjectRequests.$inferSelect;
const lodged = async (values: Partial<Row>) => {
  const id = createId();
  await db.insert(dataSubjectRequests).values({ id, userId, subjectEmail: 'someone@example.com', slaDeadline: new Date(), ...values });
  return id;
};
const failedHoursAgo = (hours: number, values: Partial<Row> = {}) =>
  lodged({ status: 'failed', lastError: 'storage is down', startedAt: new Date(Date.now() - hours * HOUR), ...values });
const request = async (id: string) => (await db.select().from(dataSubjectRequests).where(eq(dataSubjectRequests.id, id)))[0];
const post = (body: Record<string, unknown> = {}) =>
  POST(new Request('https://x/api/admin/gdpr/erasure', { method: 'POST', body: JSON.stringify({ userId, confirmation: `ERASE ${userId}`, ...body }) }));

describe('an erasure whose retries have run out', () => {
  it('is queued again, and its sites are cleared after that', async () => {
    const id = await failedHoursAgo(25);
    const response = await post();

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ requestId: id, jobId: 'job-1' });
    expect(calls.order).toEqual([`queue ${id}`, `clear ${id} true`]);
    expect(await request(id)).toMatchObject({ status: 'queued', jobId: 'job-1', forceDelete: true });
    expect(await dataSubjectRequestRepository.claimErasure(id, userId)).toBe(true);
  });

  it('is queued once when two admins ask at the same time', async () => {
    const id = await failedHoursAgo(25);
    const responses = await Promise.all([post(), post()]);

    expect(responses.map((response) => response.status)).toEqual([202, 202]);
    const bodies = await Promise.all(responses.map((response) => response.json()));
    expect(bodies.filter((body) => body.jobId)).toHaveLength(1);
    expect(bodies.filter((body) => body.message === 'Erasure already in progress')).toHaveLength(1);
    expect(calls.order.filter((call) => call.startsWith('queue'))).toEqual([`queue ${id}`]);
  });

  it('keeps what was decided about shared drives when the admin does not force it', async () => {
    const id = await failedHoursAgo(25);
    await post({ forceDelete: false });
    expect(await request(id)).toMatchObject({ status: 'queued', forceDelete: false });
    expect(calls.order).toContain(`clear ${id} false`);
  });

  it('does not take back a force-delete granted before', async () => {
    const id = await failedHoursAgo(25, { forceDelete: true });
    await post({ forceDelete: false });
    expect(await request(id)).toMatchObject({ status: 'queued', forceDelete: true });
    expect(calls.order).toContain(`clear ${id} true`);
  });

  it('can be tried again when it cannot be queued', async () => {
    const id = await failedHoursAgo(25);
    calls.queueDown = true;
    expect((await post()).status).toBe(500);
    expect(await request(id)).toMatchObject({ status: 'failed', lastError: expect.stringContaining('processor down') });
    expect(calls.order).toEqual([]);

    calls.queueDown = false;
    expect(await (await post()).json()).toMatchObject({ requestId: id, jobId: 'job-1' });
  });

  it('is refused for the owner of an organization', async () => {
    const id = await failedHoursAgo(25);
    await db.insert(organizations).values({ name: 'Org', slug: `org-${createId()}`, ownerId: userId });
    expect((await post()).status).toBe(400);
    expect((await request(id)).status).toBe('failed');
    expect(calls.order).toEqual([]);
  });
});

describe('an erasure under way', () => {
  it.each([
    ['waiting for its next retry', { status: 'failed', startedAt: new Date(Date.now() - 23 * HOUR) }],
    ['queued', { status: 'queued', jobId: 'job-0' }],
    ['running', { status: 'in_progress', startedAt: new Date(Date.now() - 25 * HOUR) }],
  ] as const)('is left as it is: %s', async (_name, values) => {
    const id = await lodged(values);
    const before = await request(id);
    expect(await (await post()).json()).toMatchObject({ message: 'Erasure already in progress', requestId: id });
    expect(await request(id)).toEqual(before);
    expect(calls.order).toEqual([]);
  });
});
