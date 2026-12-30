/**
 * Database side of multipart uploads. A `pending_uploads` row with a `target` is
 * the whole state of one: no process holds any of it, so a deploy mid-upload
 * loses nothing. See multipart-upload-core for the rules.
 */

import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { files, pendingUploads, type PendingUploadTarget } from '@pagespace/db/schema/storage';
import { driveBackupFiles } from '@pagespace/db/schema/versioning';
import type { BillingPayer } from '../billing/sandbox-payer';
import {
  MULTIPART_OUTCOME_MS,
  MULTIPART_VERIFY_MS,
  fitsBesideReservations,
  multipartExpiresAt,
} from './multipart-upload-core';
import { canStartUpload, pendingUploadExpiresAt } from './pending-uploads-core';
import type { DrizzleTx } from './storage-repository';
import { buildS3Key } from './upload-validation';

type PendingUploadRow = typeof pendingUploads.$inferSelect;
/** A row whose `target` is set: a multipart upload rather than a single PUT. */
export type MultipartUpload = PendingUploadRow & { target: PendingUploadTarget };

const asMultipart = (row: PendingUploadRow | undefined): MultipartUpload | null =>
  row?.target ? { ...row, target: row.target } : null;

/** The drive an upload's bytes go to; null for a DM attachment. */
export const uploadDriveId = (target: PendingUploadTarget): string | null =>
  target.type === 'conversation' ? null : target.driveId;

const billsPayer = (payer: BillingPayer) =>
  payer.kind === 'org' ? eq(pendingUploads.payerOrgId, payer.orgId) : eq(pendingUploads.payerUserId, payer.userId);

type Executor = DrizzleTx | typeof db;

/** Bytes that live multipart uploads will add to a payer's storage. */
export async function reservedUploadBytes(payer: BillingPayer, now: Date = new Date(), executor: Executor = db): Promise<number> {
  const [row] = await executor
    .select({ total: sql<string | number | null>`COALESCE(SUM(${pendingUploads.fileSize}), 0)` })
    .from(pendingUploads)
    .where(and(
      billsPayer(payer),
      inArray(pendingUploads.status, ['uploading', 'verifying']),
      gt(pendingUploads.expiresAt, now),
    ));
  return Number(row?.total ?? 0);
}

/**
 * Holds the payer until the transaction ends, so two uploads can't both take its last space. An org is held by an
 * advisory lock: its usage is a sum, not a column, and only organizations/ touches its row.
 */
async function lockPayer(tx: DrizzleTx, payer: BillingPayer): Promise<void> {
  if (payer.kind === 'org') {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`org-upload-space:${payer.orgId}`}, 0))`);
  } else {
    await tx.execute(sql`SELECT 1 FROM ${users} WHERE ${users.id} = ${payer.userId} FOR UPDATE`);
  }
}

/**
 * Holds the uploader and the payer. Personal rows are taken in id order, so two
 * people uploading into each other's drives can't deadlock.
 */
export async function lockUploadParties(tx: DrizzleTx, userId: string, payer: BillingPayer): Promise<void> {
  const userIds = [...new Set([userId, ...(payer.kind === 'user' ? [payer.userId] : [])])].sort();
  for (const id of userIds) await lockPayer(tx, { kind: 'user', userId: id });
  if (payer.kind === 'org') await lockPayer(tx, payer);
}

/** Keeps a drive with its payer until the transaction ends: moving it waits, or is waited for. */
export async function holdDrive(tx: DrizzleTx, driveId: string): Promise<void> {
  await tx.execute(sql`SELECT 1 FROM ${drives} WHERE ${drives.id} = ${driveId} FOR SHARE`);
}

/** The payer's stored bytes, read under its lock. */
async function usedBytesInTx(tx: DrizzleTx, payer: BillingPayer): Promise<number> {
  if (payer.kind === 'user') {
    const [row] = await tx.select({ used: users.storageUsedBytes }).from(users).where(eq(users.id, payer.userId));
    return Number(row?.used ?? 0);
  }
  const [row] = await tx
    .select({ total: sql<string | number | null>`COALESCE(SUM(${files.sizeBytes}), 0)` })
    .from(files)
    .innerJoin(drives, eq(drives.id, files.driveId))
    .where(eq(drives.orgId, payer.orgId));
  return Number(row?.total ?? 0);
}

/**
 * Whether `addedBytes` already written in this transaction leave the payer over
 * its quota, asked under the payer's lock. An org's usage is a sum of its `files`
 * rows, so it already includes the new one; a person's counter does not yet.
 */
export async function overQuotaInTx(
  tx: DrizzleTx,
  input: { payer: BillingPayer; quotaBytes: number; addedBytes: number },
): Promise<boolean> {
  await lockPayer(tx, input.payer);
  const used = await usedBytesInTx(tx, input.payer);
  const total = input.payer.kind === 'org' ? used : used + input.addedBytes;
  return total > input.quotaBytes;
}

export type ReserveMultipartResult = { ok: true; upload: MultipartUpload } | { ok: false; reason: 'too_many_uploads' | 'no_space' };

/**
 * Reserve a multipart upload: the uploader's concurrency slot and the payer's
 * bytes, checked and taken in one transaction.
 */
export async function reserveMultipartUpload(input: {
  id: string;
  userId: string;
  fileSize: number;
  filename: string;
  mimeType: string;
  target: PendingUploadTarget;
  scopedTokenId: string | null;
  payer: BillingPayer;
  quotaBytes: number;
  maxConcurrentUploads: number;
  now?: Date;
}): Promise<ReserveMultipartResult> {
  const now = input.now ?? new Date();
  const { payer } = input;
  return db.transaction(async (tx): Promise<ReserveMultipartResult> => {
    await lockUploadParties(tx, input.userId, payer);

    const [live] = await tx
      .select({ count: sql<number>`COUNT(*)` })
      .from(pendingUploads)
      .where(and(eq(pendingUploads.userId, input.userId), eq(pendingUploads.status, 'uploading'), gt(pendingUploads.expiresAt, now)));
    if (!canStartUpload(Number(live?.count ?? 0), input.maxConcurrentUploads)) return { ok: false, reason: 'too_many_uploads' };

    const fits = fitsBesideReservations({
      quotaBytes: input.quotaBytes,
      usedBytes: await usedBytesInTx(tx, payer),
      reservedBytes: await reservedUploadBytes(payer, now, tx),
      fileSize: input.fileSize,
    });
    if (!fits) return { ok: false, reason: 'no_space' };

    const [row] = await tx.insert(pendingUploads).values({
      id: input.id,
      userId: input.userId,
      fileSize: input.fileSize,
      filename: input.filename,
      mimeType: input.mimeType,
      target: input.target,
      scopedTokenId: input.scopedTokenId,
      payerUserId: payer.kind === 'user' ? payer.userId : null,
      payerOrgId: payer.kind === 'org' ? payer.orgId : null,
      createdAt: now,
      expiresAt: multipartExpiresAt(now.getTime(), now.getTime()),
    }).returning();
    const upload = asMultipart(row);
    if (!upload) throw new Error('A multipart reservation was stored without its target');
    return { ok: true, upload };
  });
}

/** An unexpired multipart upload. With `userId`, only that user's. */
export async function findMultipartUpload(id: string, userId?: string, now: Date = new Date()): Promise<MultipartUpload | null> {
  const [row] = await db.select().from(pendingUploads).where(and(
    eq(pendingUploads.id, id),
    ...(userId === undefined ? [] : [eq(pendingUploads.userId, userId)]),
    gt(pendingUploads.expiresAt, now),
  )).limit(1);
  return asMultipart(row);
}

/** The same, locked until the transaction ends. */
export async function lockMultipartUpload(tx: DrizzleTx, id: string): Promise<MultipartUpload | null> {
  const [row] = await tx.select().from(pendingUploads).where(eq(pendingUploads.id, id)).for('update');
  return asMultipart(row);
}

export async function setStorageUploadId(id: string, storageUploadId: string): Promise<void> {
  await db.update(pendingUploads).set({ storageUploadId }).where(eq(pendingUploads.id, id));
}

/** The client is still sending: move the expiry on. False once it is no longer uploading, or has expired: then the sweep owns it. */
export async function touchMultipartUpload(upload: MultipartUpload, now: Date = new Date()): Promise<boolean> {
  const moved = await db.update(pendingUploads)
    .set({ expiresAt: multipartExpiresAt(upload.createdAt.getTime(), now.getTime()) })
    .where(and(eq(pendingUploads.id, upload.id), eq(pendingUploads.status, 'uploading'), gt(pendingUploads.expiresAt, now)));
  return (moved.rowCount ?? 0) > 0;
}

/** uploading → verifying. False when it was cancelled, had expired, or had already moved on. */
export async function markMultipartVerifying(id: string, proof: string, now: Date = new Date()): Promise<boolean> {
  const moved = await db.update(pendingUploads)
    .set({ status: 'verifying', proof, heartbeatAt: now, expiresAt: new Date(now.getTime() + MULTIPART_VERIFY_MS) })
    .where(and(eq(pendingUploads.id, id), eq(pendingUploads.status, 'uploading'), gt(pendingUploads.expiresAt, now)));
  return (moved.rowCount ?? 0) > 0;
}

/** Holds a hash until the transaction ends, so its bytes aren't removed while another upload starts to rely on them. */
export const lockContent = (tx: DrizzleTx, contentHash: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`unowned-copy:${contentHash}`}, 0))`);

/**
 * Whether anything refers to the bytes stored for a hash. A `files` row alone
 * can't tell: it goes with the drive that stored the file first, while pages in
 * other drives, and backups, keep using the bytes. Paths come in two forms, the
 * bare hash and the older storage key.
 */
export function bytesAreNeeded(contentHash: string) {
  const paths = sql`(${contentHash}, ${buildS3Key(contentHash)})`;
  return sql`(
    EXISTS (SELECT 1 FROM ${files} WHERE ${files.id} = ${contentHash} OR ${files.storagePath} IN ${paths})
    OR EXISTS (SELECT 1 FROM ${pages} WHERE ${pages.contentHash} = ${contentHash} OR ${pages.filePath} IN ${paths})
    OR EXISTS (SELECT 1 FROM ${driveBackupFiles} WHERE ${driveBackupFiles.fileId} = ${contentHash} OR ${driveBackupFiles.storagePath} IN ${paths})
  )`;
}

/** Whether an upload is putting these bytes in storage now. Only certain while holding `lockContent`. */
export async function isContentBeingStored(tx: DrizzleTx, contentHash: string, now: Date = new Date()): Promise<boolean> {
  const rows = await tx.select({ id: pendingUploads.id }).from(pendingUploads).where(and(
    eq(pendingUploads.contentHash, contentHash),
    gt(pendingUploads.expiresAt, now),
    or(isNull(pendingUploads.target), eq(pendingUploads.status, 'verifying')),
  )).limit(1);
  return rows.length > 0;
}

/** Remember what one read of the file told, so a retry doesn't read it again. */
export async function recordVerifiedContent(id: string, content: { contentHash: string; detectedMimeType: string }): Promise<void> {
  await db.transaction(async (tx) => {
    await lockContent(tx, content.contentHash);
    await tx.update(pendingUploads).set(content).where(and(eq(pendingUploads.id, id), eq(pendingUploads.status, 'verifying')));
  });
}

/**
 * Before putting an upload's bytes in their served place: note whether anything
 * needs them there already. False when the upload was cancelled, and they must not go there.
 */
export async function markUnownedCopy(id: string, contentHash: string): Promise<boolean> {
  const marked = await db.update(pendingUploads)
    .set({ unownedCopy: sql`NOT ${bytesAreNeeded(contentHash)}` })
    .where(and(eq(pendingUploads.id, id), eq(pendingUploads.status, 'verifying')));
  return (marked.rowCount ?? 0) > 0;
}

/** Notes on a single-PUT upload's row which file it is publishing. */
export async function recordPublishing(
  upload: { id: string; userId: string; fileSize: number; contentHash: string; status?: 'done' },
  now: Date = new Date(),
): Promise<void> {
  const { contentHash } = upload;
  const expiresAt = pendingUploadExpiresAt(now.getTime());
  await db.transaction(async (tx) => {
    await lockContent(tx, contentHash);
    await tx.insert(pendingUploads).values({ ...upload, expiresAt })
      .onConflictDoUpdate({ target: pendingUploads.id, set: { contentHash, expiresAt } });
  });
}

/**
 * The same for a file the server stores by itself. It takes none of the user's upload slots.
 * Release it with `releasePendingUpload`; it runs out by itself otherwise.
 */
export async function holdContent(content: { userId: string; fileSize: number; contentHash: string }): Promise<string> {
  const id = createId();
  await recordPublishing({ id, ...content, status: 'done' });
  return id;
}

/**
 * Remove the copy an upload made that came to nothing, unless something needs
 * the bytes by now, or another upload of the same file is being checked: that
 * one takes over the duty. The mark stays, for a later try, while a single-PUT
 * upload publishes the file, and when `remove` fails, which throws. The
 * row may be gone with its user; then only what else needs the bytes counts.
 */
export async function removeUnownedCopy(
  id: string,
  contentHash: string,
  /** Gets the transaction for its own reads: another connection might never come free while this one is held. */
  remove: (tx: DrizzleTx) => Promise<unknown>,
  now: Date = new Date(),
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockContent(tx, contentHash);
    const [own] = await tx.select({ unownedCopy: pendingUploads.unownedCopy }).from(pendingUploads).where(eq(pendingUploads.id, id));
    if (own && !own.unownedCopy) return;
    // First, as it waits for a finalization in progress: once that is over, its `files` row can be seen.
    const others = await tx.update(pendingUploads).set({ unownedCopy: true }).where(and(
      ne(pendingUploads.id, id),
      eq(pendingUploads.contentHash, contentHash),
      eq(pendingUploads.status, 'verifying'),
      gt(pendingUploads.expiresAt, now),
    ));
    // Before asking what needs the bytes: an upload's row goes only after its `files` row can be seen.
    const publishing = await tx.select({ id: pendingUploads.id }).from(pendingUploads).where(and(
      isNull(pendingUploads.target),
      eq(pendingUploads.contentHash, contentHash),
      gt(pendingUploads.expiresAt, now),
    )).limit(1);
    const { rows: [bytes] } = await tx.execute<{ needed: boolean }>(sql`SELECT ${bytesAreNeeded(contentHash)} AS needed`);
    if (!others.rowCount && !bytes?.needed) {
      if (publishing.length > 0) return;
      await remove(tx);
    }
    await tx.update(pendingUploads).set({ unownedCopy: false }).where(eq(pendingUploads.id, id));
  });
}

/** Copies left by uploads that failed, were cancelled or expired, and that no worker has been heard from about since `silentSince`. */
export async function listUnownedCopies(silentSince: Date, now: Date = new Date()): Promise<Array<{ id: string; contentHash: string }>> {
  const rows = await db.select({ id: pendingUploads.id, contentHash: pendingUploads.contentHash }).from(pendingUploads).where(and(
    eq(pendingUploads.unownedCopy, true),
    or(ne(pendingUploads.status, 'verifying'), lte(pendingUploads.expiresAt, now)),
    or(isNull(pendingUploads.heartbeatAt), lt(pendingUploads.heartbeatAt, silentSince)),
  )).limit(100);
  return rows.flatMap(({ id, contentHash }) => (contentHash ? [{ id, contentHash }] : []));
}

/**
 * Also after a cancel: while a worker is still copying, its copy must not be looked for.
 * Returns whether the upload still waits for its check.
 */
export async function beatMultipartVerification(id: string, now: Date = new Date()): Promise<boolean> {
  const [row] = await db.update(pendingUploads).set({ heartbeatAt: now }).where(eq(pendingUploads.id, id)).returning({ status: pendingUploads.status });
  return row?.status === 'verifying';
}

/** verifying → failed, with what to tell the uploader. False if it was no longer being verified. */
export async function failMultipartUpload(id: string, error: string, now: Date = new Date()): Promise<boolean> {
  const rows = await db.update(pendingUploads)
    .set({ status: 'failed', error, expiresAt: new Date(now.getTime() + MULTIPART_OUTCOME_MS) })
    .where(and(eq(pendingUploads.id, id), eq(pendingUploads.status, 'verifying')))
    .returning({ id: pendingUploads.id });
  return rows.length > 0;
}

/** verifying → done, in the transaction that creates the result. */
export async function completeMultipartUploadInTx(tx: DrizzleTx, id: string, resultId: string, now: Date = new Date()): Promise<void> {
  await tx.update(pendingUploads)
    .set({ status: 'done', resultId, unownedCopy: false, expiresAt: new Date(now.getTime() + MULTIPART_OUTCOME_MS) })
    .where(eq(pendingUploads.id, id));
}

/**
 * Take an upload out of use before its bytes are removed. The row stays, expired,
 * so the sweep finishes the removal if this process doesn't. Waits for a
 * finalization in progress, and returns what the upload had become when it was
 * too late to cancel.
 */
export async function cancelMultipartUpload(id: string, userId: string, now: Date = new Date()): Promise<
  { cancelled: true; upload: MultipartUpload } | { cancelled: false; upload: MultipartUpload | null }
> {
  return db.transaction(async (tx) => {
    const upload = await lockMultipartUpload(tx, id);
    if (!upload || upload.userId !== userId) return { cancelled: false, upload: null };
    if (upload.status === 'done') return { cancelled: false, upload };
    await tx.update(pendingUploads).set({ status: 'failed', error: 'Upload cancelled', expiresAt: now }).where(eq(pendingUploads.id, id));
    return { cancelled: true, upload };
  });
}

/** Expired multipart uploads: their bytes have to go before their rows. One with an unowned copy waits for the processor. */
export async function listExpiredMultipartUploads(now: Date, limit: number): Promise<MultipartUpload[]> {
  const rows = await db.select().from(pendingUploads)
    .where(and(isNotNull(pendingUploads.target), lt(pendingUploads.expiresAt, now), eq(pendingUploads.unownedCopy, false)))
    .orderBy(pendingUploads.expiresAt)
    .limit(limit);
  return rows.flatMap((row) => asMultipart(row) ?? []);
}

/**
 * Take an expired upload for the sweep before its bytes are removed: from here on
 * no request or finalization can use it. False when it came back to life first.
 */
export async function claimExpiredMultipartUpload(id: string, now: Date): Promise<boolean> {
  const claimed = await db.update(pendingUploads)
    .set({ status: 'failed', error: 'Upload expired' })
    .where(and(eq(pendingUploads.id, id), eq(pendingUploads.unownedCopy, false), lte(pendingUploads.expiresAt, now)));
  return (claimed.rowCount ?? 0) > 0;
}

/** Remove an expired row, unless it came back to life since it was read. */
export async function deleteExpiredMultipartUpload(id: string, now: Date): Promise<boolean> {
  const removed = await db.delete(pendingUploads).where(and(eq(pendingUploads.id, id), eq(pendingUploads.unownedCopy, false), lte(pendingUploads.expiresAt, now)));
  return (removed.rowCount ?? 0) > 0;
}

/** Unless it has an unowned copy: then the row stays, for the processor to find it by. */
export async function deleteMultipartUpload(id: string): Promise<void> {
  await db.delete(pendingUploads).where(and(eq(pendingUploads.id, id), eq(pendingUploads.unownedCopy, false)));
}

/** Which of these upload ids still have an unexpired row. */
export async function liveUploadIds(ids: readonly string[], now: Date = new Date()): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db.select({ id: pendingUploads.id }).from(pendingUploads)
    .where(and(inArray(pendingUploads.id, [...ids]), gt(pendingUploads.expiresAt, now)));
  return new Set(rows.map((row) => row.id));
}

/**
 * Verifying uploads no queue or worker has been heard from about since
 * `silentSince`, claimed by moving their heartbeat so each is taken once.
 */
export async function claimSilentVerifications(silentSince: Date, now: Date = new Date()): Promise<string[]> {
  const claimed = await db.update(pendingUploads)
    .set({ heartbeatAt: now })
    .where(and(
      eq(pendingUploads.status, 'verifying'),
      gt(pendingUploads.expiresAt, now),
      or(isNull(pendingUploads.heartbeatAt), lt(pendingUploads.heartbeatAt, silentSince)),
    ))
    .returning({ id: pendingUploads.id });
  return claimed.map((row) => row.id);
}
