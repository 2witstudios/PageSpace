import { db } from '@pagespace/db/db';
import { sql } from '@pagespace/db/operators';
import { isHashBlocked } from '@pagespace/lib/content-safety/blocklist';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { planParts } from '@pagespace/lib/services/multipart-upload-core';
import {
  beatMultipartVerification,
  claimSilentVerifications,
  failMultipartUpload,
  findMultipartUpload,
  listUnownedCopies,
  markUnownedCopy,
  recordVerifiedContent,
  removeUnownedCopy,
  type MultipartUpload,
} from '@pagespace/lib/services/multipart-uploads';
import { UploadStore } from '../cache/upload-store';
import { createS3Client, getS3Bucket } from '../s3-client';
import { detectContentType, isAllowedContentType } from '../services/processing-pipeline';
import { deleteOriginalUnlessHeld, isHeldForTakedown } from '../services/takedown-guard';
import { requestFinalize } from '../services/upload-finalize-client';
import type { PullVerifyJobData, VerifyLargeUploadJobData } from '../types';

/** Also how long a cancelled upload can go on being read. */
const HEARTBEAT_MS = 10 * 1000;
/** Several missed heartbeats: neither the queue nor a worker has this upload any more. */
const SILENT_MS = 3 * 60 * 1000;

let store: UploadStore | null = null;
const uploads = (): UploadStore => (store ??= new UploadStore(createS3Client(), getS3Bucket()));

/**
 * Check a large upload whose parts have been joined, and publish it.
 *
 *   hash, proof and type of the staged bytes → blocklist → copy to the served key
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
  if (upload?.status === 'done') {
    // Finalized by an attempt that then lost the answer, or could not queue the page's processing.
    await discardStaged(uploadId);
    return await processPage(upload, enqueueProcessing);
  }
  if (upload?.status !== 'verifying') return;

  await beatMultipartVerification(uploadId);
  const unwanted = new AbortController();
  const heartbeat = setInterval(() => void beatMultipartVerification(uploadId)
    .then((wanted) => { if (!wanted) unwanted.abort(); })
    .catch(() => undefined), HEARTBEAT_MS);
  try {
    let { contentHash, detectedMimeType } = upload;
    if (!contentHash || !detectedMimeType) {
      const stored = await uploads().inspect(uploadId, planParts(upload.fileSize).partSize, unwanted.signal).catch((error: unknown) => {
        if (unwanted.signal.aborted) return 'unwanted' as const;
        throw error;
      });
      // Cancelled. The web app removes the staged bytes.
      if (stored === 'unwanted') return;
      if (!stored) return await failIfStillWanted(uploadId);
      if (stored.size !== upload.fileSize) return await refuse(uploadId, 'The uploaded file is incomplete. Please upload it again.');
      // Bytes the uploader never had: a part filled from another object in storage. Or they were damaged on the way.
      if (stored.proof !== upload.proof) {
        loggers.security.warn('Large upload refused: its bytes are not the ones the uploader has', { uploadId, userId: upload.userId });
        return await refuse(uploadId, 'The file that arrived is not the one that was sent. Please upload it again.');
      }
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
      await dropCopy(uploadId, contentHash);
      return await discardStaged(uploadId);
    }

    // Written down first: this job may never get to remove what it is about to copy.
    if (!(await markUnownedCopy(uploadId, contentHash))) return;
    if (!(await uploads().publish(uploadId, contentHash, upload.fileSize))) return await failIfStillWanted(uploadId);

    const answer = await requestFinalize({ uploadId, userId: upload.userId, published: true });
    if (answer.outcome !== 'done') await dropCopy(uploadId, contentHash);
    await discardStaged(uploadId);

    if (answer.outcome === 'done') {
      await processPage({ ...upload, resultId: answer.pageId, contentHash, detectedMimeType }, enqueueProcessing);
    }
  } finally {
    clearInterval(heartbeat);
  }
}

/** Queue the processing of the page an upload became. An attachment has none. */
async function processPage(
  { target, resultId, contentHash, detectedMimeType, fileSize }: MultipartUpload,
  enqueueProcessing: (data: PullVerifyJobData) => Promise<unknown>,
): Promise<void> {
  if (target.type !== 'drive' || !resultId || !contentHash || !detectedMimeType) return;
  // Already read through, so the page's processing need not do it again.
  await enqueueProcessing({ pageId: resultId, contentHash, verified: { size: fileSize, mimeType: detectedMimeType } });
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

/** Bytes published for an upload that was then refused, unless something else needs them by now. */
const dropCopy = (uploadId: string, contentHash: string): Promise<void> =>
  removeUnownedCopy(uploadId, contentHash, async (tx) => {
    // A takedown keeps the bytes and removes them itself.
    if (await isHeldForTakedown(contentHash, tx)) return;
    if (!(await deleteOriginalUnlessHeld(contentHash, tx))) throw new Error('Storage did not remove the copy');
  });

/**
 * Remove what uploads published before they were refused, cancelled or expired,
 * and that their own job did not get to remove.
 */
export async function removeUnownedCopies(now: Date = new Date()): Promise<void> {
  for (const { id, contentHash } of await listUnownedCopies(new Date(now.getTime() - SILENT_MS), now)) {
    await dropCopy(id, contentHash).catch((error: unknown) => {
      loggers.processor.warn('Could not remove the copy of a failed upload; trying again in a minute', { uploadId: id, error: error instanceof Error ? error.message : String(error) });
    });
  }
}

/** Uploads whose check waits its turn in the queue. Not an active job: one whose upload is silent died with its worker. */
export async function uploadsWaitingInQueue(uploadIds: readonly string[]): Promise<Set<string>> {
  const { rows } = await db.execute<{ uploadId: string }>(sql`
    SELECT data->>'uploadId' AS "uploadId" FROM pgboss.job
    WHERE name = 'verify-large-upload' AND state IN ('created', 'retry') AND data->>'uploadId' = ANY(${sql.param([...uploadIds])}::text[])
  `);
  return new Set(rows.map((row) => row.uploadId));
}

/**
 * Queue uploads that wait to be checked but that nothing is working on: the web
 * app could not reach the processor, a worker died, or the job ran out of retries.
 */
export async function requeueSilentUploads(enqueue: (data: VerifyLargeUploadJobData) => Promise<unknown>, now: Date = new Date()): Promise<void> {
  const silent = await claimSilentVerifications(new Date(now.getTime() - SILENT_MS), now);
  if (silent.length === 0) return;
  const waiting = await uploadsWaitingInQueue(silent);
  for (const uploadId of silent.filter((id) => !waiting.has(id))) {
    await enqueue({ uploadId }).catch((error: unknown) => {
      loggers.processor.warn('Could not queue the check of a large upload', { uploadId, error: error instanceof Error ? error.message : String(error) });
    });
  }
}
