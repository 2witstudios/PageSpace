import { isDeepStrictEqual } from 'node:util';
import { db } from '@pagespace/db/db';
import type { PendingUploadTarget } from '@pagespace/db/schema/storage';
import { isUploadBlocked } from '@pagespace/lib/content-safety/upload-gate';
import { CONTENT_BLOCKED_MESSAGE } from '@pagespace/lib/content-safety/policy';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { automationActor, inDrives } from '@pagespace/lib/permissions/access-actor';
import { buildAttachmentFileRecord } from '@pagespace/lib/services/attachment-upload-core';
import { attachmentUploadRepository } from '@pagespace/lib/services/attachment-upload-repository';
import {
  completeMultipartUploadInTx,
  failMultipartUpload,
  findMultipartUpload,
  holdDrive,
  lockMultipartUpload,
  lockUploadParties,
  overQuotaInTx,
  uploadDriveId,
  type MultipartUpload,
} from '@pagespace/lib/services/multipart-uploads';
import { chargeStorageForStore, resolveUploadPayer, resolveUploadQuotaTarget, shouldChargeForStore } from '@pagespace/lib/services/storage-limits';
import { createUploadedPageInTx, recordPageUpload } from './finalize-page-upload';
import { recordAttachmentUpload } from './record-attachment-upload';
import { checkUploadTargetAccess } from './upload-target-access';

/**
 * done: the page or attachment exists. refused: it never will, and the uploader
 * has been told why. gone: cancelled, failed or expired, so there is nothing to do.
 */
export type FinalizeOutcome =
  | { outcome: 'done'; pageId: string | null }
  | { outcome: 'refused' }
  | { outcome: 'gone' };

class OverQuotaError extends Error {}

const done = (upload: { target: PendingUploadTarget; resultId: string | null }): FinalizeOutcome =>
  ({ outcome: 'done', pageId: upload.target.type === 'drive' ? upload.resultId : null });

/**
 * Turn a large upload the processor has read through into its page or attachment.
 *
 * Runs with no one signed in: finish checked the uploader's credential, sign-in
 * policy included, and this asks again whether they may still write there. The
 * hash, type and size come from the upload's row, which only the processor and
 * finish write: a row with a hash is one whose uploader proved to have these bytes
 * (PROOF_PATTERN, multipart-upload-core), so the file may be linked to them. The row's lock and its status make it happen once, however often
 * the job is retried.
 *
 * `published: false` means the processor found the hash on the blocklist and kept
 * the bytes out of their served place: the attempt is recorded and refused, even
 * if the hash was taken off the list a moment later.
 */
export async function finalizeLargeUpload(uploadId: string, published: boolean): Promise<FinalizeOutcome> {
  const upload = await findMultipartUpload(uploadId);
  if (!upload || upload.status === 'failed') return { outcome: 'gone' };
  if (upload.status === 'done') return done(upload);
  if (upload.status !== 'verifying' || !upload.contentHash || !upload.detectedMimeType) {
    throw new Error('Upload has not been verified');
  }

  const refuse = async (error: string): Promise<FinalizeOutcome> => {
    if (await failMultipartUpload(uploadId, error)) return { outcome: 'refused' };
    // Another finalization of the same upload settled it first, and may have made the page.
    const settled = await findMultipartUpload(uploadId);
    return settled?.status === 'done' ? done(settled) : { outcome: 'gone' };
  };

  const { target, userId, contentHash } = upload;
  const driveId = uploadDriveId(target);
  // Asked again here, as /upload/complete does: it may have been blocked since the processor looked.
  const blocked = await isUploadBlocked({ contentHash, userId, entryPoint: 'upload.verify', details: { uploadId, driveId } });
  if (blocked || !published) {
    return refuse(CONTENT_BLOCKED_MESSAGE);
  }
  // Confined to the one drive the file is going into (D-OW-62); a DM is in none.
  const actor = automationActor(userId, 'finalize-large-upload', driveId ? inDrives(driveId) : inDrives());
  const access = await checkUploadTargetAccess(actor, target, upload.scopedTokenId);
  if (!access.ok) return refuse(access.error);

  const quotaTarget = await resolveUploadQuotaTarget(userId, driveId);
  if (!quotaTarget) return refuse('The drive this file was going into no longer exists');

  const mimeType = storedMimeType(upload, upload.detectedMimeType);
  let result: { resultId: string } | { outcome: FinalizeOutcome };
  try {
    result = await db.transaction(async (tx) => {
      const locked = await lockMultipartUpload(tx, uploadId);
      if (!locked || locked.status === 'failed') return { outcome: { outcome: 'gone' } as const };
      if (locked.status === 'done') return { outcome: done(locked) };
      // Expired since it was read: its bytes are the sweep's to remove.
      if (locked.expiresAt.getTime() <= Date.now()) return { outcome: { outcome: 'gone' } as const };
      if (driveId) await holdDrive(tx, driveId);
      // The drive went to another payer since its quota was read. The processor asks again, and that one's is read.
      if (!isDeepStrictEqual(await resolveUploadPayer(userId, driveId, tx), quotaTarget.payer)) throw new Error('The drive has moved to another payer');
      // Before the `files` row, whose reference to its creator would share the lock overQuotaInTx needs alone.
      await lockUploadParties(tx, userId, quotaTarget.payer);

      let resultId: string;
      let fileWasInserted: boolean;
      if (target.type === 'drive') {
        const created = await createUploadedPageInTx(tx, {
          contentHash,
          driveId: target.driveId,
          title: target.title,
          originalName: upload.filename ?? target.title,
          mimeType,
          fileSize: upload.fileSize,
          userId,
          parentId: target.parentId,
          position: target.position,
          afterNodeId: target.afterNodeId,
        });
        resultId = created.page.id;
        fileWasInserted = created.fileWasInserted;
      } else {
        const saved = await attachmentUploadRepository.saveFileRecordAndLinkInTx(tx, {
          fileRecord: buildAttachmentFileRecord({ contentHash, target, fileSize: upload.fileSize, mimeType, userId }),
          target,
          userId,
          uploadedForThisJob: true,
        });
        if (saved.kind !== 'saved') throw new Error('An uploaded attachment was not linked');
        resultId = contentHash;
        fileWasInserted = saved.inserted;
      }

      // M8: bytes already stored under this hash are neither charged nor counted against the quota.
      if (shouldChargeForStore(fileWasInserted)) {
        const over = await overQuotaInTx(tx, { payer: quotaTarget.payer, quotaBytes: quotaTarget.quota.quotaBytes, addedBytes: upload.fileSize });
        if (over) throw new OverQuotaError();
        await chargeStorageForStore(
          userId, driveId, upload.fileSize,
          { pageId: target.type === 'drive' ? resultId : undefined, eventType: 'upload' },
          tx,
        );
      }
      await completeMultipartUploadInTx(tx, uploadId, resultId);
      return { resultId };
    });
  } catch (err) {
    if (err instanceof OverQuotaError) return refuse('There is no longer enough storage for this file');
    throw err;
  }
  if ('outcome' in result) return result.outcome;

  try {
    const recorded = { userId, contentHash, fileName: upload.filename ?? 'file', mimeType, fileSize: upload.fileSize };
    if (target.type === 'drive') await recordPageUpload({ ...recorded, driveId: target.driveId, pageId: result.resultId });
    else await recordAttachmentUpload({ ...recorded, target });
  } catch (err) {
    loggers.api.error('Recording a finalized large upload failed', err instanceof Error ? err : new Error(String(err)), { uploadId });
  }
  return done({ target, resultId: result.resultId });
}

/**
 * What each path stores today: an attachment gets the type found in its bytes, a
 * drive file the declared one (the processor acts on the found one either way).
 * A drive file declared as nothing in particular gets the found one too.
 */
function storedMimeType(upload: MultipartUpload, detected: string): string {
  if (upload.target.type !== 'drive') return detected;
  const declared = upload.mimeType ?? 'application/octet-stream';
  return declared === 'application/octet-stream' ? detected : declared;
}
