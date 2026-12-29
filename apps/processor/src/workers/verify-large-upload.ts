import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { files } from '@pagespace/db/schema/storage';
import { isHashBlocked } from '@pagespace/lib/content-safety/blocklist';
import { loggers } from '@pagespace/lib/logging/logger-config';
import {
  beatMultipartVerification,
  claimSilentVerifications,
  failMultipartUpload,
  findMultipartUpload,
  recordVerifiedContent,
} from '@pagespace/lib/services/multipart-uploads';
import { UploadStore } from '../cache/upload-store';
import { createS3Client, getS3Bucket } from '../s3-client';
import { contentStore } from '../server';
import { detectContentType, isAllowedContentType } from '../services/processing-pipeline';
import { deleteOriginalUnlessHeld } from '../services/takedown-guard';
import { requestFinalize } from '../services/upload-finalize-client';
import type { PullVerifyJobData, VerifyLargeUploadJobData } from '../types';

const HEARTBEAT_MS = 30 * 1000;
/** Several missed heartbeats: neither the queue nor a worker has this upload any more. */
const SILENT_MS = 3 * 60 * 1000;

let store: UploadStore | null = null;
const uploads = (): UploadStore => (store ??= new UploadStore(createS3Client(), getS3Bucket()));

/**
 * Check a large upload whose parts have been joined, and publish it.
 *
 *   hash and type of the staged bytes → blocklist → copy to the served key
 *   → the web app creates the page or attachment → drop the staged copy
 *
 * The staged object can't change while this runs: its part URLs died when the
 * parts were joined. So no second copy is taken first, unlike a single PUT's.
 *
 * Every step can be repeated, and a throw is retried. A definite refusal is
 * written to the upload's row for the uploader and not retried.
 */
export async function verifyLargeUpload(
  { uploadId }: VerifyLargeUploadJobData,
  enqueueProcessing: (data: PullVerifyJobData) => Promise<unknown>,
): Promise<void> {
  const upload = await findMultipartUpload(uploadId);
  if (upload?.status !== 'verifying') return;

  await beatMultipartVerification(uploadId);
  const heartbeat = setInterval(() => void beatMultipartVerification(uploadId).catch(() => undefined), HEARTBEAT_MS);
  try {
    let { contentHash, detectedMimeType } = upload;
    if (!contentHash || !detectedMimeType) {
      const stored = await uploads().inspect(uploadId);
      if (!stored) return await failIfStillWanted(uploadId);
      if (stored.size !== upload.fileSize) return await refuse(uploadId, 'The uploaded file is incomplete. Please upload it again.');
      const detected = await detectContentType(stored.sample);
      if (!isAllowedContentType(detected)) {
        loggers.security.warn('Large upload refused: disallowed content type', { uploadId, label: detected.label });
        return await refuse(uploadId, 'This file type is not allowed');
      }
      contentHash = stored.contentHash;
      detectedMimeType = detected.mimeType;
      await recordVerifiedContent(uploadId, { contentHash, detectedMimeType });
    }

    if (await isHashBlocked(contentHash)) {
      // The web app records the attempt and tells the uploader.
      await requestFinalize({ uploadId, userId: upload.userId, published: false });
      return await discardStaged(uploadId);
    }

    const alreadyStored = await contentStore.originalExists(contentHash);
    if (!(await uploads().publish(uploadId, contentHash, upload.fileSize))) return await failIfStillWanted(uploadId);

    const answer = await requestFinalize({ uploadId, userId: upload.userId, published: true });
    if (answer.outcome !== 'done' && !alreadyStored) await removeUnowned(contentHash);
    await discardStaged(uploadId);

    if (answer.outcome === 'done' && answer.pageId) {
      // Already read through, so the page's processing need not do it again.
      await enqueueProcessing({
        pageId: answer.pageId,
        contentHash,
        verified: { size: upload.fileSize, mimeType: detectedMimeType },
      });
    }
  } finally {
    clearInterval(heartbeat);
  }
}

async function refuse(uploadId: string, message: string): Promise<void> {
  await failMultipartUpload(uploadId, message);
  await discardStaged(uploadId);
}

/** The staged object is gone: expected after a cancel or a finished duplicate of this job, and otherwise a lost upload. */
async function failIfStillWanted(uploadId: string): Promise<void> {
  // Changes nothing unless the upload is still verifying.
  await failMultipartUpload(uploadId, 'The uploaded file could not be found. Please upload it again.');
}

/** Best-effort: the web app's sweep removes what is left. */
async function discardStaged(uploadId: string): Promise<void> {
  await uploads().discard(uploadId).catch((error: unknown) => {
    loggers.processor.warn('Could not remove a staged upload; the sweep will', { uploadId, error: error instanceof Error ? error.message : String(error) });
  });
}

/** Bytes this job published for an upload that was then refused, unless another upload of the same file owns them by now. */
async function removeUnowned(contentHash: string): Promise<void> {
  const [owned] = await db.select({ id: files.id }).from(files).where(eq(files.id, contentHash)).limit(1);
  if (!owned) await deleteOriginalUnlessHeld(contentHash);
}

/**
 * Queue uploads that wait to be checked but that nothing is working on: the web
 * app could not reach the processor, a worker died, or the job ran out of retries.
 */
export async function requeueSilentUploads(enqueue: (data: VerifyLargeUploadJobData) => Promise<unknown>, now: Date = new Date()): Promise<void> {
  for (const uploadId of await claimSilentVerifications(new Date(now.getTime() - SILENT_MS), now)) {
    await enqueue({ uploadId }).catch((error: unknown) => {
      loggers.processor.warn('Could not queue the check of a large upload', { uploadId, error: error instanceof Error ? error.message : String(error) });
    });
  }
}
