import { LeaveOrganizationRefusedError } from '@pagespace/lib/organizations/leave';
import { withAdminAuth } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { z } from 'zod';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { accountRepository } from '@pagespace/lib/repositories/account-repository';
import { dataSubjectRequestRepository } from '@pagespace/lib/repositories/data-subject-request-repository';
import { closeOutsideAccounts, endSubjectSessions, lodgeAndEnqueueErasure } from '@/lib/erasure/request-erasure';
import { clearSitesOfQueuedErasure } from '@/lib/erasure/clear-sites';
import type { DataSubjectRequestStatus } from '@pagespace/db/schema/data-subject-requests';
import { ErasureNotQueuedError, enqueueAccountErasure } from '@/lib/erasure/enqueue';
import { actorFromVerifiedUser } from '@/lib/auth/request-actor';

/**
 * Admin-gated Right-to-Erasure escalation (#908).
 *
 * The self-service path hard-blocks when the subject still owns multi-member
 * drives. This route is the escalation: an admin can FORCE-delete those drives
 * (orphaning co-members) when ownership transfer is impossible, satisfying the
 * Art 17 obligation. Requires an explicit typed confirmation to prevent fat
 * fingers, and records who escalated + the legal basis on the DSR row.
 */

const bodySchema = z.object({
  userId: z.string().min(1),
  // No default here: left out and `false` mean different things for a request that is started again.
  forceDelete: z.boolean().optional(),
  legalBasis: z.string().trim().min(1).optional(),
  // Must equal `ERASE <userId>` — proves the admin meant this exact subject.
  confirmation: z.string().min(1),
});

type VerifiedAdmin = Parameters<typeof actorFromVerifiedUser>[0];
type Subject = NonNullable<Awaited<ReturnType<typeof accountRepository.findById>>>;

/**
 * Queue an existing request again, with the steps of lodging: close the subject's Stripe and Apple accounts, queue it,
 * end the subject's sessions, then clear the sites it will delete.
 */
async function queueAgain({ request, admin, subject, requestId, forceDelete, legalBasis, was }: {
  request: Request;
  admin: VerifiedAdmin;
  subject: Subject;
  requestId: string;
  forceDelete: boolean;
  legalBasis: string;
  was: DataSubjectRequestStatus;
}): Promise<Response> {
  const userId = subject.id;
  try {
    const { stripeCustomer } = await closeOutsideAccounts(requestId, {
      subjectUserId: userId,
      stripeCustomerId: subject.stripeCustomerId,
      subjectAppleLinked: subject.appleId !== null,
    });
    const jobId = await enqueueAccountErasure({ requestId, userId, caller: actorFromVerifiedUser(admin) });
    await endSubjectSessions(userId);
    await dataSubjectRequestRepository.markQueued(requestId, jobId);
    auditRequest(request, {
      eventType: 'data.write',
      userId: admin.id,
      resourceType: 'data_subject_request',
      resourceId: requestId,
      details: { operation: 'requeue-erasure', subjectUserId: userId, was, forceDelete, legalBasis },
    });
    await clearSitesOfQueuedErasure(requestId);
    loggers.auth.info(`Admin ${admin.id} re-queued ${was} erasure ${requestId} for ${userId} (force=${forceDelete})`);
    return Response.json(
      { message: 'Account erasure queued again', requestId, jobId, forceDelete, stripeCustomer },
      { status: 202 }
    );
  } catch (error) {
    const message = `re-enqueue failed: ${error instanceof Error ? error.message : String(error)}`;
    if (error instanceof ErasureNotQueuedError) await dataSubjectRequestRepository.markNotQueued(requestId, message);
    else await dataSubjectRequestRepository.markFailed(requestId, message);
    loggers.auth.error(`Admin re-enqueue of ${was} erasure failed:`, error as Error);
    return Response.json({ error: `Failed to re-queue ${was} erasure` }, { status: 500 });
  }
}

export const POST = withAdminAuth(async (admin, request) => {
  let parsed;
  try {
    parsed = bodySchema.parse(await request.json());
  } catch {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const { userId, forceDelete, confirmation } = parsed;
  const legalBasis = parsed.legalBasis ?? 'admin_escalation';

  if (confirmation.trim() !== `ERASE ${userId}`) {
    return Response.json(
      { error: `Confirmation must be exactly "ERASE ${userId}"` },
      { status: 400 }
    );
  }

  const subject = await accountRepository.findById(userId);
  if (!subject) {
    return Response.json({ error: 'Target user not found' }, { status: 404 });
  }

  // Force-delete cannot erase an org Owner (ORG-6): organization ownership transfers first. The
  // worker would block the job anyway; refusing here says why instead of queueing a dead request.
  const ownedOrganizations = await accountRepository.getOwnedOrganizationNames(userId);
  if (ownedOrganizations.length > 0) {
    return Response.json(
      { error: 'User owns organizations. Transfer organization ownership first.', ownedOrganizations },
      { status: 400 }
    );
  }

  const existing = await dataSubjectRequestRepository.findActiveErasureForUser(userId);
  if (existing) {
    // Three kinds of request are queued again here, the SAME row, rather than refused. One the worker BLOCKED on
    // multi-member drives is exactly what this escalation route exists to resolve: grant force-delete, unless the
    // admin says not to. One whose retries have run out is started by nothing else, and keeps what was decided about
    // shared drives unless the admin says to force it. So does one that was never queued. The others are genuinely in flight, so report them unchanged.
    const reopened = await dataSubjectRequestRepository.reopenErasure(existing.id, {
      grantForceDelete: forceDelete ?? existing.status === 'blocked',
      admin: admin.id,
      legalBasis,
    });
    if (reopened) {
      return queueAgain({ request, admin, subject, requestId: existing.id, forceDelete: reopened.forceDelete, legalBasis, was: existing.status });
    }

    return Response.json(
      { message: 'Erasure already in progress', requestId: existing.id, status: existing.status },
      { status: 202 }
    );
  }

  const force = forceDelete ?? true;
  try {
    const { requestId, jobId, slaDeadline, stripeCustomer } = await lodgeAndEnqueueErasure({
      subjectUserId: userId,
      subjectEmail: subject.email,
      stripeCustomerId: subject.stripeCustomerId,
      caller: actorFromVerifiedUser(admin),
      requestedByType: 'admin',
      forceDelete: force,
      legalBasis,
      subjectAppleLinked: subject.appleId !== null,
    });

    loggers.auth.info(
      `Admin ${admin.id} lodged force-delete erasure for ${userId} (request ${requestId}, force=${force})`
    );

    return Response.json(
      { message: 'Account erasure queued', requestId, jobId, forceDelete: force, slaDeadline, stripeCustomer },
      { status: 202 }
    );
  } catch (error) {
    if (error instanceof LeaveOrganizationRefusedError) {
      return Response.json({ error: 'Transfer ownership of your organizations or delete them before deleting your account', code: 'org_owner_must_transfer', ownedOrganizations: await accountRepository.getOwnedOrganizationNames(userId) }, { status: 400 });
    }
    loggers.auth.error('Admin erasure escalation failed:', error as Error);
    return Response.json({ error: 'Failed to queue account erasure' }, { status: 500 });
  }
});
