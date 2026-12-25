/**
 * Data Subject Request repository — clean seam for DSR persistence.
 *
 * Thin mapping layer only: SLA math lives in `compliance/dsr/sla`, transition
 * rules in `compliance/dsr/status-machine`. Tests mock this repository, not the
 * ORM chains.
 */

import { db } from '@pagespace/db/db';
import { and, eq, inArray, desc, or, sql } from '@pagespace/db/operators';
import {
  dataSubjectRequests,
  type DataSubjectRequest,
  type DataSubjectRequestStatus,
  type DataSubjectRequestStepResult,
  type DataSubjectRequestType,
  type DataSubjectRequesterType,
} from '@pagespace/db/schema/data-subject-requests';
import { activeErasureForUser, erasureGivenUp, erasureNeverQueued, erasureTriedRecently, erasureUnderWay, lockOwnershipSubject } from '../organizations/owner-candidate';
import { accountRepository } from './account-repository';
import { currentSitesRun, drivesClearedInRun, newSitesRun } from '../compliance/erasure/cleared-sites';
import { computeSlaDeadline } from '../compliance/dsr/sla';

export interface CreateDsrInput {
  userId: string;
  subjectEmail: string;
  requestType?: DataSubjectRequestType;
  forceDelete?: boolean;
  requestedByUserId?: string | null;
  requestedByType?: DataSubjectRequesterType;
  legalBasis?: string | null;
  /** Receipt instant; the SLA clock starts here. Injected for determinism. */
  receivedAt: Date;
}

export interface UpdateStatusPatch {
  startedAt?: Date;
  completedAt?: Date;
  blockedReason?: string | null;
  jobId?: string;
  lastError?: string | null;
}

/** An erasure under way, as clearing its sites needs it. Read in one go, so `run` is one in which nothing can be published. */
export interface ErasureUnderWay {
  id: string;
  userId: string;
  forceDelete: boolean;
  run: number;
  /** Drives already recorded as cleared in this run. */
  cleared: Set<string>;
}

const withStepResults = (...results: DataSubjectRequestStepResult[]) =>
  sql`coalesce(${dataSubjectRequests.stepResults}, '[]'::jsonb) || ${JSON.stringify(results)}::jsonb`;

async function selectErasuresUnderWay(id?: string): Promise<ErasureUnderWay[]> {
  const rows = await db
    .select({ id: dataSubjectRequests.id, userId: dataSubjectRequests.userId, forceDelete: dataSubjectRequests.forceDelete, steps: dataSubjectRequests.stepResults })
    .from(dataSubjectRequests)
    .where(id === undefined ? erasureUnderWay() : and(eq(dataSubjectRequests.id, id), erasureUnderWay()));
  return rows.flatMap(({ steps, userId, ...row }) =>
    (userId ? [{ ...row, userId, run: currentSitesRun(steps), cleared: drivesClearedInRun(steps) }] : []));
}

export const dataSubjectRequestRepository = {
  create: async (input: CreateDsrInput): Promise<DataSubjectRequest> => {
    return db.transaction(async (tx) => {
      if ((input.requestType ?? 'erasure') === 'erasure') {
        await lockOwnershipSubject(tx, input.userId);
        await accountRepository.assertMayLodgeErasure(input.userId, tx);
      }
      const [row] = await tx
        .insert(dataSubjectRequests)
        .values({
          userId: input.userId,
          subjectEmail: input.subjectEmail,
          requestType: input.requestType ?? 'erasure',
          forceDelete: input.forceDelete ?? false,
          requestedByUserId: input.requestedByUserId ?? input.userId,
          requestedByType: input.requestedByType ?? 'self',
          legalBasis: input.legalBasis ?? null,
          receivedAt: input.receivedAt,
          slaDeadline: computeSlaDeadline(input.receivedAt),
          status: 'pending',
        })
        .returning();
      return row;
    });
  },

  /**
   * Install durable retirement exclusion under the owner writers' user-row lock before any purge. The first job to
   * claim a request keeps it, retries included, so a second job for the same request does nothing.
   */
  claimErasure: async (requestId: string, userId: string, jobId: string): Promise<boolean> => db.transaction(async (tx) => {
    await lockOwnershipSubject(tx, userId);
    const [request] = await tx.select({ status: dataSubjectRequests.status, jobId: dataSubjectRequests.jobId, givenUp: sql<boolean>`coalesce(${erasureGivenUp()}, false)`, underWay: sql<boolean>`coalesce(${erasureUnderWay()}, false)` }).from(dataSubjectRequests)
      .where(and(eq(dataSubjectRequests.id, requestId), eq(dataSubjectRequests.userId, userId), eq(dataSubjectRequests.requestType, 'erasure'))).for('update');
    if (!request || request.status === 'completed' || request.status === 'cancelled') return false;
    const started = request.underWay && !request.givenUp && (request.status === 'in_progress' || request.status === 'failed');
    if (started && request.jobId !== null && request.jobId !== jobId) return false;
    await tx.update(dataSubjectRequests).set({
      status: 'in_progress',
      jobId,
      blockedReason: null,
      startedAt: new Date(),
      updatedAt: new Date(),
      // Blocked, given up, or never known to be queued: its drives could be published in until now.
      ...(request.underWay ? {} : { stepResults: withStepResults(newSitesRun(new Date())) }),
    }).where(eq(dataSubjectRequests.id, requestId));
    return true;
  }),

  findById: async (id: string): Promise<DataSubjectRequest | null> => {
    const row = await db.query.dataSubjectRequests.findFirst({
      where: eq(dataSubjectRequests.id, id),
    });
    return row ?? null;
  },

  /** An active erasure, including a started worker waiting for retry, if any. */
  findActiveErasureForUser: async (userId: string): Promise<DataSubjectRequest | null> => {
    const row = await db.query.dataSubjectRequests.findFirst({
      where: activeErasureForUser(userId),
    });
    return row ?? null;
  },

  /** Every erasure waiting to run, running or being retried. */
  listErasuresUnderWay: (): Promise<ErasureUnderWay[]> => selectErasuresUnderWay(),

  /** The request, if it is an erasure waiting to run, running or being retried. */
  findErasureUnderWay: async (id: string): Promise<ErasureUnderWay | null> => (await selectErasuresUnderWay(id))[0] ?? null,

  /** How many erasures stopped before the end and are not retried any more. */
  countGivenUpErasures: async (): Promise<number> => {
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(dataSubjectRequests).where(erasureGivenUp());
    return row?.count ?? 0;
  },

  updateStatus: async (
    id: string,
    status: DataSubjectRequestStatus,
    patch: UpdateStatusPatch = {}
  ): Promise<void> => {
    await db
      .update(dataSubjectRequests)
      .set({ status, updatedAt: new Date(), ...patch })
      .where(eq(dataSubjectRequests.id, id));
  },

  /**
   * Transition a freshly-lodged (or admin-reopened) request to `queued` and
   * record the jobId — but ONLY if it is still `pending`/`blocked`. This guards
   * against a race where the durable worker has already advanced the row to
   * `in_progress`/`completed` by the time the enqueuer writes back; without the
   * guard we would regress a terminal state to `queued`. Returns the number of
   * rows updated (0 means the worker already moved on).
   */
  markQueued: async (id: string, jobId: string): Promise<number> => {
    const rows = await db
      .update(dataSubjectRequests)
      .set({ status: 'queued', jobId, blockedReason: null, updatedAt: new Date() })
      .where(
        and(
          eq(dataSubjectRequests.id, id),
          inArray(dataSubjectRequests.status, ['pending', 'blocked'])
        )
      )
      .returning({ id: dataSubjectRequests.id });
    return rows.length;
  },

  /** Failed enqueue before starting is inactive; a started worker failure remains protected for retry. */
  markFailed: async (id: string, error: string): Promise<void> => {
    await db
      .update(dataSubjectRequests)
      .set({ status: 'failed', lastError: error, updatedAt: new Date() })
      .where(eq(dataSubjectRequests.id, id));
  },

  /**
   * Admin: make an erasure ready to be queued again (`pending`, as `markQueued` expects), in one conditional update: one
   * the worker blocked, one whose retries have run out, or one that was never queued. Null when it is neither (any more), so of two admins at once
   * only one queues it, and a running attempt is never doubled. `grantForceDelete` only ever adds: a force-delete
   * granted before stays granted. The drives could be published in until now, so their sites have to be cleared again.
   */
  reopenErasure: async (id: string, options: { grantForceDelete: boolean; admin: string; legalBasis: string }): Promise<{ forceDelete: boolean } | null> => {
    const now = new Date();
    const [row] = await db
      .update(dataSubjectRequests)
      .set({
        status: 'pending',
        // The next job's to set, see `claimErasure`.
        jobId: null,
        ...(options.grantForceDelete ? { forceDelete: true } : {}),
        stepResults: withStepResults(newSitesRun(now), {
          step: 'requeued', status: 'ok', requeuedBy: options.admin, legalBasis: options.legalBasis, at: now.toISOString(),
        }),
        updatedAt: now,
      })
      .where(and(
        eq(dataSubjectRequests.id, id),
        eq(dataSubjectRequests.requestType, 'erasure'),
        or(eq(dataSubjectRequests.status, 'blocked'), erasureGivenUp(), erasureNeverQueued()),
      ))
      .returning({ forceDelete: dataSubjectRequests.forceDelete });
    return row ?? null;
  },

  /**
   * A reopened request could not be queued and it is certain that no job exists: it can be started again at once. One
   * tried in the last 24 hours was blocked before (nothing else is reopened that soon) and is blocked again, with its
   * reason; as `failed` it would count as waiting for a retry.
   */
  markNotQueued: async (id: string, error: string): Promise<void> => {
    await db
      .update(dataSubjectRequests)
      .set({
        status: sql`case when ${erasureTriedRecently()} then 'blocked' else 'failed' end::data_subject_request_status`,
        lastError: error,
        updatedAt: new Date(),
      })
      .where(and(eq(dataSubjectRequests.id, id), eq(dataSubjectRequests.status, 'pending')));
  },

  /** Append a step result to the evidence trail (immutable accumulation). */
  appendStepResult: async (
    id: string,
    result: DataSubjectRequestStepResult
  ): Promise<void> => {
    await db
      .update(dataSubjectRequests)
      .set({
        stepResults: withStepResults(result),
        updatedAt: new Date(),
      })
      .where(eq(dataSubjectRequests.id, id));
  },

  incrementAttempts: async (id: string): Promise<void> => {
    await db
      .update(dataSubjectRequests)
      .set({ attempts: sql`${dataSubjectRequests.attempts} + 1`, updatedAt: new Date() })
      .where(eq(dataSubjectRequests.id, id));
  },

  listByStatus: async (statuses: DataSubjectRequestStatus[]): Promise<DataSubjectRequest[]> => {
    return db
      .select()
      .from(dataSubjectRequests)
      .where(inArray(dataSubjectRequests.status, statuses))
      .orderBy(desc(dataSubjectRequests.slaDeadline));
  },

  /** Most-recent-first listing for the admin SLA dashboard. */
  listRecent: async (limit = 200): Promise<DataSubjectRequest[]> => {
    return db
      .select()
      .from(dataSubjectRequests)
      .orderBy(desc(dataSubjectRequests.receivedAt))
      .limit(limit);
  },
};

export type DataSubjectRequestRepository = typeof dataSubjectRequestRepository;
