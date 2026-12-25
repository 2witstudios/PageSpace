/**
 * ORG-1: an org has one HUMAN Owner. createOrganization and transferOwnership ask
 * here before anyone becomes Owner, so an agent never does.
 *
 * An AI agent is either a page (AI_CHAT) or an agent account — a users row with
 * accountType 'agent' (ADR 0008). loadOrgPrincipalKind is the one place that
 * answers 'agent' for both, so neither can ever own an org (nor be the billing
 * contact of its Stripe customer).
 */
import { db } from '@pagespace/db/db';
import { and, eq, gte, inArray, isNotNull, lt, or } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { dataSubjectRequests } from '@pagespace/db/schema/data-subject-requests';
import { pages } from '@pagespace/db/schema/core';

export type OrgPrincipalKind = 'human' | 'agent';

export type OrgOwnerCandidateDecision =
  | { ok: true }
  | { ok: false; status: 400; reason: 'owner_not_human' }
  | { ok: false; status: 404; reason: 'owner_not_found' };

export const decideOrgOwnerCandidate = (kind: OrgPrincipalKind | null): OrgOwnerCandidateDecision => {
  if (kind === null) return { ok: false, status: 404, reason: 'owner_not_found' };
  if (kind === 'agent') return { ok: false, status: 400, reason: 'owner_not_human' };
  return { ok: true };
};

type Executor = Pick<typeof db, 'select'>;

/** What `id` names: a person (a human users row), an AI agent (an agent account or an AI_CHAT page), or nothing. */
export async function loadOrgPrincipalKind(executor: Executor, id: string): Promise<OrgPrincipalKind | null> {
  const [user] = await executor
    .select({ id: users.id, accountType: users.accountType })
    .from(users)
    .where(eq(users.id, id))
    .limit(1);
  if (user) return user.accountType === 'agent' ? 'agent' : 'human';
  const [agent] = await executor
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.id, id), eq(pages.type, 'AI_CHAT')))
    .limit(1);
  return agent ? 'agent' : null;
}

/** Serialize erasure/ownership writers without blocking the requester/subject foreign-key KEY SHARE checks. */
export async function lockOwnershipSubject(executor: Executor, userId: string): Promise<void> {
  await executor.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
}

/** A started worker can retry after failure; a failed enqueue before starting is inactive. */
export const activeErasureForUser = (userId: string) => and(
  eq(dataSubjectRequests.userId, userId), eq(dataSubjectRequests.requestType, 'erasure'),
  or(inArray(dataSubjectRequests.status, ['pending', 'queued', 'in_progress', 'blocked']),
    and(eq(dataSubjectRequests.status, 'failed'), isNotNull(dataSubjectRequests.startedAt))),
);

/**
 * A failed attempt leaves the request `failed` until the next one starts, which sets `startedAt` again. With the
 * queue's settings (processor queue-manager.ts, `account-erasure`: 10 retries, 60 s doubling, and pg-boss's own 15
 * minutes per attempt) that is at most 17.1 + 0.25 hours after the last start. Later than this, the retries have run out.
 */
const RETRIES_OVER_MS = 24 * 60 * 60 * 1000;
const retriesOver = () => new Date(Date.now() - RETRIES_OVER_MS);

/** An erasure waiting to run, running or being retried. A blocked one deletes nothing until an admin decides. */
export const erasureUnderWay = () => and(
  eq(dataSubjectRequests.requestType, 'erasure'),
  or(inArray(dataSubjectRequests.status, ['pending', 'queued', 'in_progress']),
    and(eq(dataSubjectRequests.status, 'failed'), gte(dataSubjectRequests.startedAt, retriesOver()))),
);

/**
 * An erasure that started and is not retried any more: it failed, or its process died in the last attempt and left it
 * `in_progress`. An attempt sets `startedAt` when it begins and lasts minutes, so a live one never looks like this.
 * The second kind still counts as under way too: nothing opens again before an admin has looked at it.
 */
export const erasureGivenUp = () => and(
  eq(dataSubjectRequests.requestType, 'erasure'), inArray(dataSubjectRequests.status, ['failed', 'in_progress']),
  lt(dataSubjectRequests.startedAt, retriesOver()),
);

/** Its last attempt is so recent that the queue may still retry it. */
export const erasureTriedRecently = () => gte(dataSubjectRequests.startedAt, retriesOver());

/**
 * An erasure left between being lodged (or reopened) and being queued: the web app writes the request at every step in
 * between, and those take seconds. A job can have been queued all the same; `claimErasure` lets only one run it.
 */
const QUEUEING_OVER_MS = 15 * 60 * 1000;
export const erasureNeverQueued = () => and(
  eq(dataSubjectRequests.requestType, 'erasure'), eq(dataSubjectRequests.status, 'pending'),
  lt(dataSubjectRequests.updatedAt, new Date(Date.now() - QUEUEING_OVER_MS)),
);

export async function ownerHasActiveErasure(executor: Executor, userId: string): Promise<boolean> {
  await lockOwnershipSubject(executor, userId);
  const [request] = await executor.select({ id: dataSubjectRequests.id }).from(dataSubjectRequests)
    .where(activeErasureForUser(userId)).limit(1);
  return Boolean(request);
}
