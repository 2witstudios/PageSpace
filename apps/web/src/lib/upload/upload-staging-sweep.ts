import { DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { claimExpiredMultipartUpload, deleteExpiredMultipartUpload, listExpiredMultipartUploads, liveUploadIds } from '@pagespace/lib/services/multipart-uploads';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { getS3Bucket, getS3Client } from '@/lib/presigned-url';
import { abortStorageUpload, listUnfinishedStorageUploads } from './multipart-storage';
import { deleteStoredObject } from './s3-effects';
import { buildUploadStagingKey } from './upload-staging';

/**
 * Reclaim per-job upload objects nothing will ever read: a staging PUT that was
 * never completed or cancelled, a re-PUT after completion, or a holding copy
 * left by a crash mid-verify. None of them is served.
 *
 * 24 hours is far beyond the 15-minute presign TTL plus the time /complete
 * takes, so a single-PUT upload in flight is never touched. A multipart upload
 * can take a week, so one whose `pending_uploads` row is live is always skipped.
 */
const UPLOAD_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PREFIXES = ['uploads/staging/', 'uploads/verifying/'] as const;
/**
 * Each run lists both prefixes to the end, so a stale object is always reached
 * however many fresh ones sort before it. The prefixes hold at most a day of
 * in-flight uploads plus what is due for deletion, so a full listing is small;
 * this cap (1,000 pages = 1M objects) only stops a runaway loop.
 */
const MAX_PAGES_PER_PREFIX = 1000;
/** Uploads in parts go to the first; the processor's copies above 5 GB go to the second. */
const UNFINISHED_PREFIXES = ['uploads/staging/', 'files/'] as const;
/** Expired multipart uploads removed by one run; the next takes the rest. */
const MAX_EXPIRED_PER_RUN = 500;

/** The upload a staging or holding key belongs to: `uploads/staging/<id>`, `uploads/verifying/<id>/<attempt>`. */
const uploadIdOf = (key: string): string => key.split('/')[2] ?? '';

/**
 * Drop multipart uploads nobody finished, and rows whose outcome has been
 * readable for a day. Storage bills the parts of an unfinished upload until it is
 * aborted, and only the row knows its ID, so the row goes last.
 *
 * Then the leftovers no row knows of, where storage can list them: their user was
 * deleted, a crash fell between storage and the database, or the processor was
 * killed while copying a large file to where it is served from. No copy takes
 * anything near a day, and aborting one never touches a finished object.
 */
export async function sweepAbandonedMultipartUploads(now: Date = new Date()): Promise<number> {
  let removed = 0;
  let failed = 0;
  const attempt = async (work: () => Promise<boolean>) => {
    try {
      if (await work()) removed += 1;
    } catch (error) {
      failed += 1;
      loggers.system.warn('Could not remove an abandoned upload', { error: error instanceof Error ? error.message : String(error) });
    }
  };

  for (const upload of await listExpiredMultipartUploads(now, MAX_EXPIRED_PER_RUN)) {
    await attempt(async () => {
      if (!(await claimExpiredMultipartUpload(upload.id, now))) return false;
      const key = buildUploadStagingKey(upload.id);
      if (upload.storageUploadId) await abortStorageUpload(key, upload.storageUploadId);
      await deleteStoredObject(key);
      return deleteExpiredMultipartUpload(upload.id, now);
    });
  }

  for (const prefix of UNFINISHED_PREFIXES) {
    let after: { key: string; storageUploadId: string } | undefined;
    for (let page = 0; page < MAX_PAGES_PER_PREFIX; page++) {
      const { uploads, next } = await listUnfinishedStorageUploads(prefix, after);
      const old = uploads.filter((upload) => upload.initiatedAt.getTime() < now.getTime() - UPLOAD_STAGING_MAX_AGE_MS);
      const live = await liveUploadIds(old.map((upload) => uploadIdOf(upload.key)), now);
      for (const upload of old) {
        if (live.has(uploadIdOf(upload.key))) continue;
        await attempt(async () => {
          await abortStorageUpload(upload.key, upload.storageUploadId);
          return true;
        });
      }
      if (!next) break;
      after = next;
    }
  }

  if (failed > 0) throw new Error(`${failed} abandoned uploads were not removed (${removed} were)`);
  return removed;
}

/**
 * Number of objects deleted. `DeleteObjects` reports per-object failures inside
 * a successful response; those are not counted, and after the whole sweep has
 * run they are thrown as one error so the cron reports a partial failure.
 */
export async function sweepStaleUploadStaging(now: Date = new Date()): Promise<number> {
  const client = getS3Client();
  const bucket = getS3Bucket();
  const cutoff = now.getTime() - UPLOAD_STAGING_MAX_AGE_MS;
  let deleted = 0;
  let attempted = 0;
  const errorCodes = new Set<string>();

  for (const prefix of PREFIXES) {
    let continuationToken: string | undefined;
    for (let page = 0; page < MAX_PAGES_PER_PREFIX; page++) {
      const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: continuationToken }));
      const old = (listed.Contents ?? [])
        .filter((object) => object.Key?.startsWith(prefix) && object.LastModified && object.LastModified.getTime() < cutoff)
        .map((object) => object.Key as string);
      const live = await liveUploadIds(old.map(uploadIdOf), now);
      const stale = old.filter((key) => !live.has(uploadIdOf(key))).map((Key) => ({ Key }));
      if (stale.length > 0) {
        const result = await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: stale, Quiet: true } }));
        const failed = result.Errors ?? [];
        for (const error of failed) errorCodes.add(error.Code ?? 'Unknown');
        attempted += stale.length;
        deleted += stale.length - failed.length;
      }
      if (!listed.IsTruncated || !listed.NextContinuationToken) break;
      continuationToken = listed.NextContinuationToken;
    }
  }
  if (errorCodes.size > 0) {
    throw new Error(`${attempted - deleted} of ${attempted} stale upload objects were not deleted: ${[...errorCodes].join(', ')}`);
  }
  return deleted;
}
