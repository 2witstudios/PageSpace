/**
 * Multipart uploads of large files, the web side:
 *
 *   start → the client sends parts straight to storage → finish
 *         → the processor hashes and checks the file → finalize-large-upload.ts
 *
 * All state is in the upload's `pending_uploads` row, so any web process can
 * serve any step. Shared by drive files and channel/DM attachments; their routes
 * only decide who may start one.
 */

import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import type { PendingUploadTarget } from '@pagespace/db/schema/storage';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { buildAttachmentResult } from '@pagespace/lib/services/attachment-upload-core';
import {
  MAX_PARTS_PER_REQUEST,
  missingParts,
  partLength,
  planParts,
} from '@pagespace/lib/services/multipart-upload-core';
import {
  cancelMultipartUpload,
  deleteMultipartUpload,
  findMultipartUpload,
  markMultipartVerifying,
  reserveMultipartUpload,
  setStorageUploadId,
  touchMultipartUpload,
  uploadDriveId,
  type MultipartUpload,
} from '@pagespace/lib/services/multipart-uploads';
import { STORAGE_TIERS, checkUploadQuotaTarget, getUserStorageQuota, resolveUploadQuotaTarget } from '@pagespace/lib/services/storage-limits';
import { validateFileSize, validateMimeTypeDeclaration } from '@pagespace/lib/services/upload-validation';
import { sanitizeFilenameForHeader } from '@pagespace/lib/utils/file-security';
import { isScopedMCPAuth, type AuthResult } from '@/lib/auth';
import { getPrincipalBatchPagePermissions } from '@/lib/auth/principal-permissions';
import { actorFromAuth } from '@/lib/auth/request-actor';
import {
  abortStorageUpload,
  completeStorageUpload,
  createStorageUpload,
  listReceivedParts,
  signPart,
  storedObjectSize,
} from './multipart-storage';
import { requestUploadVerification } from './processor-effects';
import { deleteStoredObject } from './s3-effects';
import { getUploadSigningClient } from './upload-signing';
import { buildUploadStagingKey } from './upload-staging';
import { checkUploadTargetAccess } from './upload-target-access';

/** Long enough for one part on a slow line; the client asks again for one that expired. */
const PART_URL_TTL_SECONDS = 60 * 60;

export interface MultipartResult {
  status: number;
  body: Record<string, unknown>;
}

const refuse = (status: number, error: string, extra: Record<string, unknown> = {}): MultipartResult => ({ status, body: { error, ...extra } });
const NO_SUCH_UPLOAD = refuse(404, 'This upload has expired or was cancelled. Please upload the file again.');
const NOT_UPLOADING = refuse(409, 'This upload is already finished');

/** The drive-scoped token a request came with, if it did. */
export const scopedTokenIdOf = (auth: AuthResult): string | null => (isScopedMCPAuth(auth) ? auth.tokenId : null);

export async function startMultipartUpload(input: {
  request: Request;
  userId: string;
  /** Already authorized by the route. */
  target: PendingUploadTarget;
  scopedTokenId: string | null;
  filename: string;
  mimeType: string;
  fileSize: number;
}): Promise<MultipartResult> {
  const { userId, target, filename, mimeType, fileSize } = input;
  if (!Number.isSafeInteger(fileSize)) return refuse(400, 'Invalid file size');
  // Throws without an upload key, before a slot is taken for parts that could never be signed.
  getUploadSigningClient();

  const mime = validateMimeTypeDeclaration(mimeType);
  if (!mime.ok) return refuse(400, mime.error.message);

  // WAL-9, O-9: the drive's payer is checked, never merely the uploader.
  const quotaTarget = await resolveUploadQuotaTarget(userId, uploadDriveId(target));
  // The concurrency limit is the uploader's own tier, as reserveConcurrentUploadSlot has it.
  const uploader = await getUserStorageQuota(userId);
  if (!quotaTarget || !uploader) return refuse(500, 'Could not retrieve storage quota');

  const size = validateFileSize(fileSize, quotaTarget.quota.tier);
  if (!size.ok) return refuse(413, size.error.message);
  const quota = await checkUploadQuotaTarget(quotaTarget, fileSize);
  if (!quota.allowed) return refuse(413, quota.reason ?? 'Not enough storage', { storageInfo: quota.quota });

  const id = createId();
  const reserved = await reserveMultipartUpload({
    id,
    userId,
    fileSize,
    filename,
    mimeType,
    target,
    scopedTokenId: input.scopedTokenId,
    payer: quotaTarget.payer,
    quotaBytes: quotaTarget.quota.quotaBytes,
    maxConcurrentUploads: STORAGE_TIERS[uploader.tier].maxConcurrentUploads,
  });
  if (!reserved.ok) {
    return reserved.reason === 'too_many_uploads'
      ? refuse(429, 'Too many concurrent uploads. Please wait for current uploads to complete.')
      : refuse(413, 'Not enough storage: other uploads in progress will use the space that is left.');
  }

  const key = buildUploadStagingKey(id);
  let storageUploadId: string | null = null;
  try {
    storageUploadId = await createStorageUpload(key, mimeType);
    await setStorageUploadId(id, storageUploadId);
  } catch (err) {
    if (storageUploadId) await abortStorageUpload(key, storageUploadId).catch(() => undefined);
    await deleteMultipartUpload(id).catch(() => undefined);
    throw err;
  }

  auditRequest(input.request, {
    eventType: 'data.write',
    userId,
    resourceType: 'file',
    resourceId: id,
    details: { action: 'multipart-start', targetType: target.type, driveId: uploadDriveId(target), fileSize },
  });
  return { status: 200, body: { jobId: id, ...planParts(fileSize), expiresAt: reserved.upload.expiresAt.toISOString() } };
}

/** URLs for the parts asked for, the headers each must be sent with, and, on request, which parts storage already holds. */
export async function signMultipartParts(input: {
  upload: MultipartUpload;
  partNumbers: readonly number[];
  includeReceived: boolean;
}): Promise<MultipartResult> {
  const { upload, partNumbers } = input;
  if (partNumbers.length > MAX_PARTS_PER_REQUEST) return refuse(400, `At most ${MAX_PARTS_PER_REQUEST} parts can be requested at once`);
  const lengths = partNumbers.map((partNumber) => ({ partNumber, size: partLength(upload.fileSize, partNumber) }));
  if (lengths.some((part) => part.size === null)) return refuse(400, 'Invalid part number');

  if (upload.status !== 'uploading') return NOT_UPLOADING;
  const { storageUploadId } = upload;
  if (!storageUploadId || !(await touchMultipartUpload(upload))) return NO_SUCH_UPLOAD;

  const key = buildUploadStagingKey(upload.id);
  const parts = await Promise.all(lengths.map(async ({ partNumber, size }) => ({
    partNumber,
    size,
    url: await signPart({ key, storageUploadId, partNumber, size: size as number, ttlSeconds: PART_URL_TTL_SECONDS }),
  })));
  const body: Record<string, unknown> = { parts, headers: {}, expiresAt: new Date(Date.now() + PART_URL_TTL_SECONDS * 1000).toISOString() };
  if (input.includeReceived) {
    const received = await listReceivedParts(key, storageUploadId);
    if (received === null) return NO_SUCH_UPLOAD;
    const missing = new Set(missingParts(upload.fileSize, received));
    body.received = received.map((part) => part.partNumber).filter((n) => !missing.has(n));
  }
  return { status: 200, body };
}

/**
 * Join the parts and hand the file to the processor. Safe to repeat: storage may
 * have joined them for a request whose answer never arrived.
 */
export async function finishMultipartUpload(input: {
  request: Request;
  auth: AuthResult;
  upload: MultipartUpload;
  /** See PROOF_PATTERN. The processor compares it with what storage holds. */
  proof: string;
}): Promise<MultipartResult> {
  const { auth, upload } = input;
  const actor = actorFromAuth(auth);
  if (upload.status !== 'uploading') return describeMultipartUpload(upload, auth);
  if (!upload.storageUploadId) return NO_SUCH_UPLOAD;

  const access = await checkUploadTargetAccess(actor, upload.target, scopedTokenIdOf(auth));
  if (!access.ok) return refuse(403, access.error);

  const key = buildUploadStagingKey(upload.id);
  const received = await listReceivedParts(key, upload.storageUploadId);
  if (received) {
    const missing = missingParts(upload.fileSize, received);
    if (missing.length > 0) return refuse(409, 'Some parts of the file have not arrived', { missingParts: missing });
    await completeStorageUpload(key, upload.storageUploadId, received);
  }
  // Also reached when storage no longer knew the upload: then only a joined object of the right size will do.
  if ((await storedObjectSize(key)) !== upload.fileSize) {
    // A concurrent cancel removes the object; one that finished first has moved the row on.
    const current = await findMultipartUpload(upload.id);
    if (current && current.status !== 'uploading') return describeMultipartUpload(current, auth);
    return refuse(409, 'The uploaded file is not the size that was declared. Please upload it again.');
  }

  if (!(await markMultipartVerifying(upload.id, input.proof))) {
    const current = await findMultipartUpload(upload.id);
    if (current) return describeMultipartUpload(current, auth);
    // Cancelled while the parts were being joined, after the cancel had looked for an object to remove.
    await deleteStoredObject(key).catch(() => undefined);
    return NO_SUCH_UPLOAD;
  }

  auditRequest(input.request, {
    eventType: 'data.write',
    userId: upload.userId,
    resourceType: 'file',
    resourceId: upload.id,
    details: { action: 'multipart-finish', targetType: upload.target.type, driveId: uploadDriveId(upload.target), fileSize: upload.fileSize },
  });
  try {
    await requestUploadVerification(actor, upload.id);
  } catch (err) {
    // Not lost: the processor looks for unqueued ones itself every minute.
    loggers.api.warn('Could not queue the check of a large upload; the processor will pick it up', {
      uploadId: upload.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return { status: 202, body: { status: 'verifying' } };
}

/**
 * What the uploader is told: 202 while it is being checked, 200 with the result
 * once there is one. That can be read for a day, so the page only by someone who
 * may still view it.
 */
export async function describeMultipartUpload(upload: MultipartUpload, auth: AuthResult): Promise<MultipartResult> {
  switch (upload.status) {
    case 'uploading':
      return { status: 200, body: { status: 'uploading' } };
    case 'verifying':
      return { status: 202, body: { status: 'verifying' } };
    case 'failed':
      return { status: 200, body: { status: 'failed', error: upload.error ?? 'Upload failed' } };
    case 'done': {
      if (upload.target.type === 'drive') {
        const page = upload.resultId ? await db.query.pages.findFirst({ where: eq(pages.id, upload.resultId) }) : undefined;
        if (!page) return { status: 200, body: { status: 'failed', error: 'The uploaded file has since been deleted' } };
        // A check that fails throws, so the client asks again: "no access" here is final.
        const access = await getPrincipalBatchPagePermissions(auth, [page.id], { throwOnError: true });
        return access.get(page.id)?.canView
          ? { status: 200, body: { status: 'done', page, contentHash: upload.contentHash } }
          : { status: 200, body: { status: 'failed', error: 'The file was uploaded, but you do not have access to open it. There is no need to upload it again.' } };
      }
      const originalName = upload.filename ?? 'file';
      const file = buildAttachmentResult({
        contentHash: upload.contentHash ?? '',
        originalName,
        sanitizedName: sanitizeFilenameForHeader(originalName),
        size: upload.fileSize,
        mimeType: upload.detectedMimeType ?? 'application/octet-stream',
      });
      return { status: 200, body: { status: 'done', file } };
    }
  }
}

/** Remove an upload's bytes from storage, then its row. Throws, leaving the row for the sweep, if storage can't. */
export async function discardMultipartUpload(upload: MultipartUpload): Promise<void> {
  const key = buildUploadStagingKey(upload.id);
  if (upload.storageUploadId) await abortStorageUpload(key, upload.storageUploadId);
  await deleteStoredObject(key);
  await deleteMultipartUpload(upload.id);
}

export async function cancelUpload(input: { request: Request; upload: MultipartUpload }): Promise<MultipartResult> {
  const { upload } = input;
  const result = await cancelMultipartUpload(upload.id, upload.userId);
  if (!result.cancelled) return result.upload ? refuse(409, 'This upload already finished') : NO_SUCH_UPLOAD;

  await discardMultipartUpload(result.upload).catch((err: unknown) => {
    loggers.api.warn('A cancelled upload is left for the sweep to remove', {
      uploadId: upload.id,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  auditRequest(input.request, {
    eventType: 'data.write',
    userId: upload.userId,
    resourceType: 'file',
    resourceId: upload.id,
    details: { action: 'upload-cancel' },
  });
  return { status: 200, body: { success: true } };
}
