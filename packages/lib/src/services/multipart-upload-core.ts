/**
 * Pure rules for multipart uploads: how a large file is cut into parts, how long
 * its reservation lives, and what an upload in each state may still do. Safe to
 * import in the browser.
 */

const MB = 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;

/** Files up to this size go up in one PUT; larger ones in parts. */
export const SINGLE_PUT_MAX_BYTES = 64 * MB;

/** S3 refuses parts below 5 MB (but the last) and more than 10,000 parts. */
export const MIN_PART_BYTES = 16 * MB;
/** Below storage's 10,000, so rounding can't reach it. */
const MAX_PARTS = 9_000;

/** Most part URLs signed by one request. */
export const MAX_PARTS_PER_REQUEST = 100;

/** An upload nobody continues is dropped after a day. */
export const MULTIPART_IDLE_MS = 24 * HOUR_MS;
/** However active, an upload has a week to finish. */
export const MULTIPART_MAX_AGE_MS = 7 * 24 * HOUR_MS;
/** How long the check of a finished upload is kept trying. */
export const MULTIPART_VERIFY_MS = 48 * HOUR_MS;
/** How long the outcome stays readable. */
export const MULTIPART_OUTCOME_MS = 24 * HOUR_MS;

export const usesMultipart = (fileSize: number): boolean => fileSize > SINGLE_PUT_MAX_BYTES;

export interface PartPlan {
  partSize: number;
  partCount: number;
}

/** Depends on the size alone, so client and server always agree without exchanging it. */
export function planParts(fileSize: number): PartPlan {
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
    throw new Error('A multipart upload needs a file size of at least one byte');
  }
  const partSize = Math.max(MIN_PART_BYTES, Math.ceil(fileSize / MAX_PARTS / MB) * MB);
  return { partSize, partCount: Math.ceil(fileSize / partSize) };
}

/** Exact byte length of a part (numbered from 1); null when the file has no such part. */
export function partLength(fileSize: number, partNumber: number): number | null {
  const { partSize, partCount } = planParts(fileSize);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > partCount) return null;
  return partNumber < partCount ? partSize : fileSize - partSize * (partCount - 1);
}

/** The parts storage does not hold at their exact length. */
export function missingParts(fileSize: number, received: ReadonlyArray<{ partNumber: number; size: number }>): number[] {
  const sizes = new Map(received.map((part) => [part.partNumber, part.size]));
  const missing: number[] = [];
  for (let n = 1; n <= planParts(fileSize).partCount; n++) {
    if (sizes.get(n) !== partLength(fileSize, n)) missing.push(n);
  }
  return missing;
}

/**
 * How an uploader shows that the bytes in storage are ones they have:
 *
 *   digest of a part = SHA-256(upload ID + the part's bytes), in hex
 *   proof            = SHA-256(the digests of all parts, in order), in hex
 *
 * A signed part URL doesn't show it: see PART_HEADERS for what some stores let it
 * be used for. The processor works the proof out again from what was stored. The upload ID, new and random
 * for every upload, makes digests learned anywhere else useless.
 */
export const PROOF_PATTERN = /^[a-f0-9]{64}$/;

/**
 * Sent, and signed, with every part, so its URL can't be used to read other
 * objects. Some stores (MinIO) accept an `x-amz-copy-source` header that the
 * signature doesn't cover and fill the part from the object it names. The ETag
 * they answer with is an MD5 of what was copied, and of a few bytes that gives
 * the bytes away. No object has this ETag, so such a copy is always refused. A
 * part sent as it should be is no copy, and the header means nothing to it.
 *
 * Browsers send it only if the bucket's CORS rules allow the header.
 */
export const PART_HEADERS: Readonly<Record<string, string>> = { 'x-amz-copy-source-if-match': '"none"' };

/** Expiry after activity at `nowMs`: a day on, but never past a week from the start. */
export function multipartExpiresAt(createdAtMs: number, nowMs: number): Date {
  return new Date(Math.min(nowMs + MULTIPART_IDLE_MS, createdAtMs + MULTIPART_MAX_AGE_MS));
}

/** Whether `fileSize` more bytes fit beside what is stored and what other live uploads hold. */
export function fitsBesideReservations(input: {
  quotaBytes: number;
  usedBytes: number;
  reservedBytes: number;
  fileSize: number;
}): boolean {
  return input.usedBytes + input.reservedBytes + input.fileSize <= input.quotaBytes;
}

export const SAFE_UPLOAD_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Where a client's presigned PUT lands: a per-job staging key, never the
 * content-addressed `files/<hash>/original` that pages are served from.
 *
 * A presigned PUT binds a key and a length, not the bytes, and stays valid for
 * its whole TTL. Signing it for the served key would let a client overwrite
 * bytes that /complete already verified. Only the server writes the served key,
 * from bytes it hashed: a holding copy for a single PUT (promote-staged-upload.ts),
 * the staged object itself for a multipart upload, whose part URLs are dead once
 * its parts are joined (the processor's verify-large-upload.ts).
 *
 * Reclaim: /complete and /cancel delete a job's staging object. One left by a
 * PUT that is never completed or cancelled — or by a re-PUT after completion —
 * is served by nothing and is reclaimed after a day by the sweep-expired cron
 * (upload-staging-sweep.ts).
 */
export function buildUploadStagingKey(uploadId: string): string {
  if (!SAFE_UPLOAD_ID.test(uploadId)) {
    throw new Error('Refusing to build a staging key from an unsafe job id');
  }
  return `uploads/staging/${uploadId}`;
}
