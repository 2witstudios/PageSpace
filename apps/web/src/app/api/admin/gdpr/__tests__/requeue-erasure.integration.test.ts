// @vitest-environment node
/**
 * An admin queues an erasure again whose retries have run out — REAL Postgres, the real route. Faked: the admin's
 * session, the processor's queue, the publish bucket, Stripe and Apple.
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

const calls = vi.hoisted(() => ({
  order: [] as string[], audited: [] as unknown[], queueDown: false as false | 'unreachable' | 'no answer', cloud: true, stripeError: null as Error | null, onQueued: null as null | ((jobId: string) => Promise<void>),
}));

vi.mock('@/lib/auth', () => ({
  withAdminAuth: (handler: (admin: { id: string }, request: Request) => Promise<Response>) => (request: Request) => handler({ id: 'admin' }, request),
}));
vi.mock('@/lib/erasure/enqueue', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/erasure/enqueue')>();
  return {
    ...original,
    enqueueAccountErasure: async ({ requestId }: { requestId: string }) => {
      if (calls.queueDown === 'unreachable') throw new original.ErasureNotQueuedError(new Error('processor down'));
      if (calls.queueDown) throw new Error('processor down');
      calls.order.push(`queue ${requestId}`);
      const jobId = `job-${calls.order.filter((call) => call.startsWith('queue')).length}`;
      await calls.onQueued?.(jobId);
      return jobId;
    },
  };
});
vi.mock('@/lib/erasure/clear-sites', () => ({
  clearSitesOfQueuedErasure: async (requestId: string) => { calls.order.push(`clear ${requestId}`); },
}));
vi.mock('@pagespace/lib/deployment-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/deployment-mode')>()),
  isCloud: () => calls.cloud,
}));
vi.mock('@/lib/stripe/client', () => ({
  stripe: { customers: { del: async (customer: string) => {
    calls.order.push(`stripe ${customer}`);
    if (calls.stripeError) throw calls.stripeError;
  } } },
}));
vi.mock('@pagespace/lib/auth/apple/revoke-apple-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/auth/apple/revoke-apple-tokens')>()),
  revokeAndDiscardAppleTokens: async (subject: string) => {
    calls.order.push(`apple ${subject}`);
    return { hadTokens: true, revoked: 1, failed: 0, unconfigured: false };
  },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: (_request: Request, event: unknown) => { calls.audited.push(event); } }));
vi.mock('@/lib/erasure/request-erasure', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/erasure/request-erasure')>()),
  lodgeAndEnqueueErasure: async () => { throw new Error('a second request was lodged'); },
}));

import { drivesClearedInRun } from '@pagespace/lib/compliance/erasure/cleared-sites';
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
  calls.audited = [];
  calls.queueDown = false;
  calls.cloud = true;
  calls.stripeError = null;
  calls.onQueued = null;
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
const tokenVersion = async () => (await db.select({ version: users.tokenVersion }).from(users).where(eq(users.id, userId)))[0].version;
const post = (body: Record<string, unknown> = {}) =>
  POST(new Request('https://x/api/admin/gdpr/erasure', { method: 'POST', body: JSON.stringify({ userId, confirmation: `ERASE ${userId}`, ...body }) }));

describe('an erasure whose retries have run out', () => {
  it('is queued again, with the sessions ended, and its sites are cleared after that', async () => {
    const id = await failedHoursAgo(25);
    const before = await tokenVersion();
    const response = await post();

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ requestId: id, jobId: 'job-1' });
    expect(calls.order).toEqual([`apple ${userId}`, `queue ${id}`, `clear ${id}`]);
    expect(await request(id)).toMatchObject({ status: 'queued', jobId: 'job-1', forceDelete: false });
    expect(calls.audited).toEqual([expect.objectContaining({
      userId: 'admin', resourceId: id, details: { operation: 'requeue-erasure', subjectUserId: userId, was: 'failed', forceDelete: false, legalBasis: 'admin_escalation' },
    })]);
    expect(await tokenVersion()).toBe(before + 1);
    expect(await dataSubjectRequestRepository.claimErasure(id, userId, 'job-1')).toBe(true);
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

  it('needs its sites cleared again', async () => {
    const id = await failedHoursAgo(25, { stepResults: [{ step: 'published-sites', status: 'ok', run: 0, clearedDrives: ['d1'], at: new Date().toISOString() }] });
    expect((await dataSubjectRequestRepository.findById(id))?.stepResults).toHaveLength(1);
    await post();
    const { stepResults } = await request(id);
    expect(drivesClearedInRun(stepResults)).toEqual(new Set());
  });

  it.each([
    { granted: false, asked: undefined, then: false },
    { granted: false, asked: false, then: false },
    { granted: false, asked: true, then: true },
    { granted: true, asked: undefined, then: true },
    { granted: true, asked: false, then: true },
  ])('forces shared drives only when that was granted before or is asked for now: %o', async ({ granted, asked, then }) => {
    const id = await failedHoursAgo(25, { forceDelete: granted });
    expect(await (await post({ forceDelete: asked })).json()).toMatchObject({ forceDelete: then });
    expect(await request(id)).toMatchObject({ status: 'queued', forceDelete: then });
  });

  it.each(['failed', 'blocked'] as const)('says who queued it again and on what basis: %s', async (status) => {
    const id = await failedHoursAgo(25, { status, legalBasis: 'first' });
    await post({ legalBasis: 'case 12' });
    const after = await request(id);
    expect(after.legalBasis).toBe('first');
    expect(after.stepResults).toContainEqual(expect.objectContaining({ step: 'requeued', requeuedBy: 'admin', legalBasis: 'case 12' }));
  });

  it('includes one whose process died in its last attempt', async () => {
    const id = await failedHoursAgo(25, { status: 'in_progress', stepResults: [{ step: 'published-sites', status: 'ok', run: 0, clearedDrives: ['d1'], at: new Date().toISOString() }] });
    const counted = await dataSubjectRequestRepository.countGivenUpErasures();
    expect(await dataSubjectRequestRepository.findErasureUnderWay(id)).not.toBeNull();

    const bodies = await Promise.all((await Promise.all([post(), post()])).map((response) => response.json()));
    expect(bodies.filter((body) => body.jobId)).toHaveLength(1);
    const after = await request(id);
    expect(after.status).toBe('queued');
    expect(drivesClearedInRun(after.stepResults)).toEqual(new Set());
    expect(await dataSubjectRequestRepository.countGivenUpErasures()).toBeLessThan(counted);
  });

  it.each(['unreachable', 'no answer'] as const)('can be tried again when it cannot be queued: %s', async (reason) => {
    const id = await failedHoursAgo(25);
    calls.queueDown = reason;
    expect((await post()).status).toBe(500);
    expect(await request(id)).toMatchObject({ status: 'failed', lastError: expect.stringContaining('processor down') });
    expect(calls.order).toEqual([`apple ${userId}`]);
    expect(calls.audited).toEqual([]);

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

describe('the accounts elsewhere of a request queued again', () => {
  const steps = async (id: string) =>
    Object.fromEntries(((await request(id)).stepResults ?? []).map(({ step, status, detail }) => [step, { status, detail }]));
  const customer = async () => {
    const stripeCustomerId = `cus_${createId()}`;
    await db.update(users).set({ stripeCustomerId }).where(eq(users.id, userId));
    return stripeCustomerId;
  };

  it.each(['failed', 'blocked'] as const)('are closed before it is queued: %s', async (status) => {
    const current = await customer();
    const id = await failedHoursAgo(25, { status });
    expect((await post()).status).toBe(202);

    expect(calls.order).toEqual([`stripe ${current}`, `apple ${userId}`, `queue ${id}`, `clear ${id}`]);
    expect(await steps(id)).toMatchObject({
      'stripe-customer': { status: 'ok', detail: `deleted ${current}` },
      'revoke-apple-tokens': { status: 'ok' },
    });
  });

  it('count as closed when the first attempt has deleted the customer', async () => {
    const current = await customer();
    calls.stripeError = Object.assign(new Error('No such customer'), { code: 'resource_missing' });
    const id = await failedHoursAgo(25);
    expect((await post()).status).toBe(202);
    expect((await steps(id))['stripe-customer']).toEqual({ status: 'ok', detail: `already deleted ${current}` });
  });

  it('do not hold up the erasure when Stripe is down', async () => {
    const current = await customer();
    calls.stripeError = new Error('stripe is down');
    const id = await failedHoursAgo(25);
    const response = await post();
    expect(response.status).toBe(202);
    const answer = await response.json();
    expect((await request(id)).status).toBe('queued');
    expect((await steps(id))['stripe-customer']).toEqual({ status: 'failed', detail: `not deleted ${current}: stripe is down` });
    expect(answer).toMatchObject({ requestId: id, stripeCustomer: 'failed' });
  });

  it('include no Stripe customer outside the cloud', async () => {
    await customer();
    calls.cloud = false;
    const id = await failedHoursAgo(25);
    await post();
    expect(calls.order).toEqual([`apple ${userId}`, `queue ${id}`, `clear ${id}`]);
  });
});

describe('an erasure the worker blocked', () => {
  const blocked = (values: Partial<Row> = {}) => failedHoursAgo(1, { status: 'blocked', blockedReason: 'shared drives', ...values });

  it.each([
    { granted: false, asked: undefined, then: true },
    { granted: false, asked: true, then: true },
    { granted: false, asked: false, then: false },
    { granted: true, asked: false, then: true },
  ])('is forced unless the admin says not to: %o', async ({ granted, asked, then }) => {
    const before = await tokenVersion();
    const id = await blocked({ forceDelete: granted });
    expect((await post({ forceDelete: asked })).status).toBe(202);
    expect(await request(id)).toMatchObject({ status: 'queued', forceDelete: then, blockedReason: null });
    expect(await tokenVersion()).toBe(before + 1);
  });

  it('is queued once when two admins ask at the same time', async () => {
    const id = await blocked();
    const bodies = await Promise.all((await Promise.all([post(), post()])).map((response) => response.json()));
    expect(bodies.filter((body) => body.jobId)).toHaveLength(1);
    expect(calls.order.filter((call) => call.startsWith('queue'))).toEqual([`queue ${id}`]);
  });
});

describe('an erasure the worker takes up before its queueing is recorded', () => {
  it('stays blocked when the worker blocks it that soon, and can be started again', async () => {
    const id = await failedHoursAgo(1, { status: 'blocked', blockedReason: 'shared drives' });
    calls.onQueued = async (jobId) => {
      expect(await dataSubjectRequestRepository.claimErasure(id, userId, jobId)).toBe(true);
      await dataSubjectRequestRepository.updateStatus(id, 'blocked', { blockedReason: 'still shared' });
    };
    expect((await post({ forceDelete: false })).status).toBe(202);
    expect(await request(id)).toMatchObject({ status: 'blocked', blockedReason: 'still shared' });

    calls.onQueued = null;
    expect(await (await post()).json()).toMatchObject({ requestId: id, jobId: 'job-2' });
    expect(await request(id)).toMatchObject({ status: 'queued', jobId: 'job-2' });
  });
});

describe('a blocked erasure that could not be queued', () => {
  const tried = async (reason: 'unreachable' | 'no answer') => {
    const id = await failedHoursAgo(1, { status: 'blocked', blockedReason: 'shared drives' });
    calls.queueDown = reason;
    expect((await post()).status).toBe(500);
    calls.queueDown = false;
    return id;
  };

  it('is blocked again and can be started again at once when no job can exist', async () => {
    const id = await tried('unreachable');
    expect(await request(id)).toMatchObject({ status: 'blocked', blockedReason: 'shared drives', lastError: expect.stringContaining('processor down') });
    expect(await (await post()).json()).toMatchObject({ requestId: id, jobId: 'job-1' });
    expect(await request(id)).toMatchObject({ status: 'queued', blockedReason: null });
  });

  it('waits when there may be a job, which can still run', async () => {
    const id = await tried('no answer');
    expect(await (await post()).json()).toMatchObject({ message: 'Erasure already in progress', requestId: id });
    expect(await dataSubjectRequestRepository.claimErasure(id, userId, 'the job')).toBe(true);
  });
});

describe('an erasure that was never queued', () => {
  const MINUTE = 60 * 1000;
  const pendingFor = (minutes: number, values: Partial<Row> = {}) =>
    lodged({ status: 'pending', updatedAt: new Date(Date.now() - minutes * MINUTE), ...values });

  it('is queued once after 15 minutes, when two admins ask at the same time', async () => {
    const id = await pendingFor(16, { stepResults: [{ step: 'published-sites', status: 'ok', run: 0, clearedDrives: ['d1'], at: new Date().toISOString() }] });
    const bodies = await Promise.all((await Promise.all([post(), post()])).map((response) => response.json()));
    expect(bodies.filter((body) => body.jobId)).toHaveLength(1);
    const after = await request(id);
    expect(after).toMatchObject({ status: 'queued', forceDelete: false });
    expect(drivesClearedInRun(after.stepResults)).toEqual(new Set());
  });

  it('is left alone before that', async () => {
    const id = await pendingFor(14);
    expect(await (await post()).json()).toMatchObject({ message: 'Erasure already in progress', requestId: id });
    expect(calls.order).toEqual([]);
  });

  it('is run by one job only when the first had been queued after all', async () => {
    const id = await pendingFor(16);
    await post();
    const claim = (job: string) => dataSubjectRequestRepository.claimErasure(id, userId, job);
    const claimed = await Promise.all([claim('early'), claim('job-1')]);
    expect(claimed.filter(Boolean)).toHaveLength(1);

    const [mine, other] = claimed[0] ? ['early', 'job-1'] : ['job-1', 'early'];
    await dataSubjectRequestRepository.markFailed(id, 'storage is down');
    expect(await claim(other)).toBe(false);
    expect(await claim(mine)).toBe(true);
  });
});

describe('an erasure under way', () => {
  it.each([
    ['waiting for its next retry', { status: 'failed', startedAt: new Date(Date.now() - 23 * HOUR) }],
    ['queued', { status: 'queued', jobId: 'job-0' }],
    ['running', { status: 'in_progress', startedAt: new Date(Date.now() - 23 * HOUR) }],
  ] as const)('is left as it is: %s', async (_name, values) => {
    const id = await lodged(values);
    const before = await request(id);
    expect(await (await post()).json()).toMatchObject({ message: 'Erasure already in progress', requestId: id });
    expect(await request(id)).toEqual(before);
    expect(calls.order).toEqual([]);
  });
});
