/**
 * Effectful orchestration for direct-to-S3 channel/DM attachment uploads.
 *
 * Lives in apps/web (not @pagespace/lib) because the S3 presign effects are
 * web-local — mirroring the page-file presign/complete routes. All decision
 * logic is delegated to the pure core in @pagespace/lib/services/attachment-upload-core;
 * this module only sequences effects (quota, semaphore, S3, DB, processor verify,
 * audit) and maps them to an {status, body} result the thin routes return verbatim.
 */

import {
  resolveUploadQuotaTarget,
  checkUploadQuotaTarget,
  reserveConcurrentUploadSlot,
  chargeStorageForStore,
  shouldChargeForStore,
} from '@pagespace/lib/services/storage-limits';
import { releasePendingUpload } from '@pagespace/lib/services/pending-uploads';
import { uploadSemaphore } from '@pagespace/lib/services/upload-semaphore';
import { buildS3Key } from '@pagespace/lib/services/upload-validation';
import { attachmentUploadRepository } from '@pagespace/lib/services/attachment-upload-repository';
import {
  validateAttachmentPresign,
  buildAttachmentFileRecord,
  buildAttachmentResult,
  slotTargetMatches,
  attachmentFileDriveId,
  type AttachmentTarget,
} from '@pagespace/lib/services/attachment-upload-core';
import { sanitizeFilenameForHeader } from '@pagespace/lib/utils/file-security';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { isUploadBlocked } from '@pagespace/lib/content-safety/upload-gate';
import { CONTENT_BLOCKED_MESSAGE, CONTENT_BLOCKED_STATUS } from '@pagespace/lib/content-safety/policy';
import { getActorInfo, logFileActivity } from '@pagespace/lib/monitoring/activity-logger';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { checkObjectExists, deleteStoredObject, issuePresignedPutUrl } from './s3-effects';
import { promoteStagedUpload } from './promote-staged-upload';
import { buildUploadStagingKey } from './upload-staging';
import { verifyAttachmentBytes, type AttachmentVerifyResult } from './attachment-verify-effect';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

const PRESIGN_TTL = 900;

/** Neutral refusal for a blocklisted hash — never says why. */
const contentBlockedResult = (): OrchestratorResult => ({
  status: CONTENT_BLOCKED_STATUS,
  body: { error: CONTENT_BLOCKED_MESSAGE },
});

/** The same answer whether or not the file is in storage. */
const notVerifiedResult = (): OrchestratorResult => ({
  status: 409,
  body: { error: 'This file could not be verified for upload. Please re-upload the original file.' },
});

/** IDs recorded on the audit event when a blocked attachment is refused. */
function blockedAttemptDetails(target: AttachmentTarget): Record<string, unknown> {
  return {
    targetType: target.type,
    targetId: target.type === 'page' ? target.pageId : target.conversationId,
  };
}

export interface OrchestratorResult {
  status: number;
  body: Record<string, unknown>;
}

export interface PresignAttachmentArgs {
  userId: string;
  target: AttachmentTarget;
  request: Request;
  contentHash: string;
  filename: string;
  mimeType: string;
  fileSize: number;
}

/**
 * Reserve an upload slot and issue a presigned PUT URL, or say the file needs no
 * upload when it is stored and the caller may reuse it (canReuseStoredFile). The
 * slot carries the server-trusted hash/size/mime + target binding so /complete
 * can't be replayed with divergent params or against a different target.
 */
export async function presignAttachment(args: PresignAttachmentArgs): Promise<OrchestratorResult> {
  const { userId, target, request, contentHash, filename, mimeType, fileSize } = args;

  // WAL-9, O-9: a channel attachment in an org drive is checked against the org's quota; a DM
  // attachment has no drive and stays on the uploader's. Resolved once, so the org's usage is
  // read once per request (#2719 review P2-2).
  const fileDriveId = attachmentFileDriveId(target);
  const quotaTarget = await resolveUploadQuotaTarget(userId, fileDriveId);
  if (!quotaTarget) return { status: 500, body: { error: 'Could not retrieve storage quota' } };
  const { quota } = quotaTarget;

  const validation = validateAttachmentPresign({ contentHash, mimeType, fileSize, tier: quota.tier });
  if (!validation.ok) return { status: validation.status, body: { error: validation.error } };
  const canonicalHash = validation.canonicalHash;

  // Content blocklist — before any storage probe, slot or presigned URL.
  if (await isUploadBlocked({ contentHash: canonicalHash, userId, entryPoint: 'attachment.presign', request, details: blockedAttemptDetails(target) })) {
    return contentBlockedResult();
  }

  const quotaCheck = await checkUploadQuotaTarget(quotaTarget, fileSize);
  if (!quotaCheck.allowed) {
    return { status: 413, body: { error: quotaCheck.reason, storageInfo: quotaCheck.quota } };
  }

  const key = buildS3Key(canonicalHash);
  const skipUpload =
    (await attachmentUploadRepository.canReuseStoredFile({ fileId: canonicalHash, target, userId })) &&
    (await checkObjectExists(key));

  const jobId = await uploadSemaphore.acquireUploadSlot(userId, quota.tier, fileSize, {
    contentHash: canonicalHash,
    driveId: attachmentFileDriveId(target) ?? '',
    fileSize,
    mimeType,
    attachmentTarget: target,
  });
  if (!jobId) {
    return {
      status: 429,
      body: { error: 'Too many concurrent uploads. Please wait for current uploads to complete.' },
    };
  }

  // Any failure after the slot is acquired must release it, or it leaks until the
  // semaphore's stale-slot sweep.
  try {
    // #2154/#2225: atomic cross-process reservation — see the page-file
    // presign route's identical comment for why this must be one atomic
    // check-and-insert rather than a separate check then a separate insert.
    const reserved = await reserveConcurrentUploadSlot(jobId, userId, fileSize);
    if (!reserved) {
      uploadSemaphore.releaseUploadSlot(jobId);
      return {
        status: 429,
        body: { error: 'Too many concurrent uploads. Please wait for current uploads to complete.' },
      };
    }

    if (skipUpload) {
      return { status: 200, body: { alreadyExists: true, jobId, key } };
    }

    // A per-job staging key, never `key` itself: completion publishes only bytes
    // it hashed, so a re-PUT later can't overwrite the served object.
    const url = await issuePresignedPutUrl(buildUploadStagingKey(jobId), mimeType, fileSize, PRESIGN_TTL);
    const expiresAt = new Date(Date.now() + PRESIGN_TTL * 1000).toISOString();

    auditRequest(request, {
      eventType: 'data.write',
      userId,
      resourceType: 'file',
      resourceId: canonicalHash,
      details: { action: 'attachment-presign', targetType: target.type, filename, fileSize },
    });

    return { status: 200, body: { url, jobId, key, expiresAt } };
  } catch (err) {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    throw err;
  }
}

export interface CompleteAttachmentArgs {
  actor: AccessActor;
  target: AttachmentTarget;
  request: Request;
  jobId: string;
  filename: string;
}

/**
 * Finalize an attachment upload: verify the slot/target binding, re-hash the
 * stored bytes via the processor (zero-trust), then create the content-addressed
 * `files` row + the page/conversation linkage and charge storage. Returns the
 * target-agnostic FileAttachment the client references when sending the message.
 */
export async function completeAttachment(args: CompleteAttachmentArgs): Promise<OrchestratorResult> {
  const { actor, target, request, jobId, filename } = args;
  const userId = actor.userId;

  // hash/size/mime + target come from the presign-reserved slot, never the body —
  // and the slot must be an attachment slot bound to *this* target.
  const reserved = uploadSemaphore.getSlotMetadata(jobId, userId);
  if (!reserved || !reserved.attachmentTarget || !slotTargetMatches(reserved.attachmentTarget, target)) {
    return { status: 403, body: { error: 'Invalid or expired jobId' } };
  }
  // Only the content hash is read from the slot: the MIME and byte length are
  // taken from the processor's verification result (authoritative), not the
  // client-declared presign values.
  const { contentHash, fileSize: reservedSize } = reserved;

  // Content blocklist, re-checked: the hash may have been blocked since presign,
  // and the dedup path reaches here without any PUT. Before the processor reads it.
  // A lookup that throws must still release both reservations, like every other
  // failure below, then propagate.
  let blocked: boolean;
  try {
    blocked = await isUploadBlocked({ contentHash, userId, entryPoint: 'attachment.complete', request, details: blockedAttemptDetails(target) });
  } catch (err) {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    throw err;
  }
  if (blocked) {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    return contentBlockedResult();
  }

  // Publish the staged bytes to the served key, but only a server-only copy this
  // server hashed (promote-staged-upload.ts). With no staging object, the caller
  // must be allowed to reuse the stored file; checked here before storage is read,
  // and again with the link. The processor verify below re-hashes the served
  // object either way and supplies the true MIME type.
  let uploadedForThisJob: boolean;
  try {
    const promoted = await promoteStagedUpload({ jobId, contentHash, maxBytes: reservedSize, servedKey: buildS3Key(contentHash) });
    if (promoted.status === 'mismatch') {
      uploadSemaphore.releaseUploadSlot(jobId);
      await releasePendingUpload(jobId).catch(() => undefined);
      return { status: 422, body: { error: 'Uploaded file failed integrity verification' } };
    }
    uploadedForThisJob = promoted.status === 'promoted';
    if (!uploadedForThisJob && !(await attachmentUploadRepository.canReuseStoredFile({ fileId: contentHash, target, userId }))) {
      uploadSemaphore.releaseUploadSlot(jobId);
      await releasePendingUpload(jobId).catch(() => undefined);
      return notVerifiedResult();
    }
  } catch (err) {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    loggers.api.error('Attachment staging promotion failed', err as Error);
    return { status: 503, body: { error: 'File verification is temporarily unavailable. Please try again.' } };
  }

  // Synchronous byte verification before any rows exist. The processor re-hashes
  // the stored object (deleting it on mismatch) and returns the true MIME type and
  // authoritative byte length. A *throw* here (network error / verify timeout) must
  // still release the reserved slot + active-upload count, or they leak until the
  // semaphore's stale-slot sweep and the user hits their concurrency cap meanwhile.
  let verify: AttachmentVerifyResult;
  try {
    verify = await verifyAttachmentBytes({ actor, target, contentHash });
  } catch (err) {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    loggers.api.error('Attachment verify call failed', err as Error);
    return { status: 503, body: { error: 'File verification is temporarily unavailable. Please try again.' } };
  }
  if (!verify.ok) {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    return { status: verify.status, body: { error: verify.error } };
  }
  const storedMime = verify.detectedMime;
  // Persist and charge the authoritative size the processor actually read — not the
  // client-declared presign size. The presigned PUT enforces ContentLength so they
  // match for fresh uploads, but the dedup path (alreadyExists) skips the PUT, so a
  // client could otherwise declare a smaller size against a pre-existing object and
  // under-report storage / forge the file row.
  const resolvedSize = verify.size;

  // M8: only the first physical store of a content-addressed blob inserts the
  // `files` row; charge storage once on that insert (symmetric with the single
  // credit the reaper issues at unlink) rather than on every dedup completion.
  // The file-row insert and target link run in ONE transaction so a link failure
  // rolls the insert back — a retry then re-inserts and is charged, instead of
  // leaving an orphaned, never-charged row (inserted=false forever).
  let fileWasInserted = false;
  try {
    const saved = await attachmentUploadRepository.saveFileRecordAndLink({
      fileRecord: buildAttachmentFileRecord({ contentHash, target, fileSize: resolvedSize, mimeType: storedMime, userId }),
      target,
      userId,
      uploadedForThisJob,
    });
    if (saved.kind === 'not_linkable') {
      uploadSemaphore.releaseUploadSlot(jobId);
      await releasePendingUpload(jobId).catch(() => undefined);
      return notVerifiedResult();
    }
    fileWasInserted = saved.inserted;
  } catch (err) {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    throw err;
  }

  uploadSemaphore.releaseUploadSlot(jobId);

  // The file is linked. Everything below is best-effort bookkeeping — a failure
  // here must not turn a successful upload into a 500 (which would make the client
  // retry and double-charge storage).
  try {
    // Isolated from the rest of this block: a transient failure releasing the
    // pending_uploads row must not skip the storage charge or audit/activity
    // logging below (#2225 review — CodeRabbit).
    await releasePendingUpload(jobId).catch((err) => {
      loggers.api.warn('releasePendingUpload failed after successful complete', {
        jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    if (shouldChargeForStore(fileWasInserted)) {
      await chargeStorageForStore(userId, attachmentFileDriveId(target), resolvedSize, { eventType: 'upload' });
    }
    auditRequest(request, {
      eventType: 'data.write',
      userId,
      resourceType: target.type === 'page' ? 'channel_upload' : 'dm_upload',
      resourceId: contentHash,
      details: { targetId: target.type === 'page' ? target.pageId : target.conversationId },
    });
    const actorInfo = await getActorInfo(userId);
    logFileActivity(
      userId,
      'upload',
      {
        fileId: contentHash,
        fileName: filename,
        fileType: storedMime,
        fileSize: resolvedSize,
        driveId: attachmentFileDriveId(target),
        pageId: target.type === 'page' ? target.pageId : undefined,
      },
      actorInfo,
    );
  } catch (err) {
    loggers.api.error('Post-commit bookkeeping failed for attachment upload', err as Error);
  }

  const file = buildAttachmentResult({
    contentHash,
    originalName: filename,
    sanitizedName: sanitizeFilenameForHeader(filename),
    size: resolvedSize,
    mimeType: storedMime,
  });

  return { status: 200, body: { success: true, file } };
}

/**
 * Release a presign-reserved slot when the client-side PUT fails before
 * /complete. The slot is user-owned, so identity (not the target) gates it.
 */
export async function cancelAttachment(args: { userId: string; jobId: string }): Promise<OrchestratorResult> {
  const { userId, jobId } = args;

  if (!uploadSemaphore.verifySlotOwner(jobId, userId)) {
    return { status: 403, body: { error: 'Invalid or expired jobId' } };
  }

  uploadSemaphore.releaseUploadSlot(jobId);
  await releasePendingUpload(jobId).catch(() => undefined);
  // Whatever was PUT for this job is served by nothing; best-effort removal.
  await Promise.resolve().then(() => deleteStoredObject(buildUploadStagingKey(jobId))).catch(() => undefined);
  return { status: 200, body: { success: true } };
}
