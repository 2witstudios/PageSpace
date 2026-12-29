/**
 * Persistence seam for the polymorphic attachment-upload pipeline.
 *
 * Tests mock this module to assert the file row + linkage payloads without
 * touching the ORM chain (per unit-test-rubric §4).
 *
 * @module @pagespace/lib/services/attachment-upload-repository
 */

import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { files, filePages, fileConversations } from '@pagespace/db/schema/storage';
import type { AttachmentTarget, FileRecordInput } from './attachment-upload-core';

export type { FileRecordInput };

// The transaction executor type (also satisfied by `db`), so the link helper can
// run on the same transactional client as the file-row insert.
type DrizzleTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = DrizzleTx | typeof db;

async function linkOnExecutor(
  tx: Executor,
  target: AttachmentTarget,
  fileId: string,
  userId: string,
): Promise<void> {
  switch (target.type) {
    case 'page':
      await tx
        .insert(filePages)
        .values({ fileId, pageId: target.pageId, linkedBy: userId, linkSource: 'channel-upload' })
        .onConflictDoNothing();
      return;

    case 'conversation':
      await tx
        .insert(fileConversations)
        .values({ fileId, conversationId: target.conversationId, linkedBy: userId, linkSource: 'dm-upload' })
        .onConflictDoNothing();
      return;

    default: {
      const _exhaustive: never = target;
      void _exhaustive;
      throw new Error(
        `Unknown attachment target type: ${(target as { type?: unknown }).type}`
      );
    }
  }
}

export interface SaveFileRecordAndLinkInput {
  fileRecord: FileRecordInput;
  target: AttachmentTarget;
  userId: string;
  /** The server hashed bytes uploaded for this job. False when the upload step was skipped. */
  uploadedForThisJob: boolean;
}

export type SaveFileRecordAndLinkResult =
  | { kind: 'saved'; inserted: boolean }
  /** Nothing was uploaded for this job, and the caller had no link to the stored file. Nothing was written. */
  | { kind: 'not_linkable' };

/**
 * Whether a file already in storage may be attached here without uploading it
 * again: the caller created it, or it is already attached to this very target,
 * whose people can open it as it is.
 */
async function canReuseStoredFile(
  input: { fileId: string; target: AttachmentTarget; userId: string },
  executor: Executor = db,
): Promise<boolean> {
  const { fileId, target, userId } = input;
  const [file] = await executor.select({ createdBy: files.createdBy }).from(files).where(eq(files.id, fileId)).limit(1);
  if (!file) return false;
  if (file.createdBy === userId) return true;

  const links = target.type === 'page'
    ? await executor
        .select({ fileId: filePages.fileId })
        .from(filePages)
        .where(and(eq(filePages.fileId, fileId), eq(filePages.pageId, target.pageId)))
        .limit(1)
    : await executor
        .select({ fileId: fileConversations.fileId })
        .from(fileConversations)
        .where(and(eq(fileConversations.fileId, fileId), eq(fileConversations.conversationId, target.conversationId)))
        .limit(1);
  return links.length > 0;
}

/**
 * Persist the content-addressed `files` row AND its target linkage atomically in
 * one transaction, returning whether THIS call inserted the file row (first
 * physical store).
 *
 * Atomicity is the point (M8 retry-safety): if the link insert fails, the file
 * row insert is rolled back too, so a retry re-inserts the row and `inserted`
 * is true again — the single first-store storage charge is never permanently
 * skipped by a transient linkage failure that left an orphaned, uncharged row.
 *
 * Without bytes uploaded for this job, only a file the caller may reuse is linked
 * (canReuseStoredFile), decided here so that nothing stored meanwhile counts.
 */
async function saveFileRecordAndLink(input: SaveFileRecordAndLinkInput): Promise<SaveFileRecordAndLinkResult> {
  return db.transaction((tx) => saveFileRecordAndLinkInTx(tx, input));
}

/** The same, in the caller's transaction. */
async function saveFileRecordAndLinkInTx(tx: DrizzleTx, input: SaveFileRecordAndLinkInput): Promise<SaveFileRecordAndLinkResult> {
  const { fileRecord, target, userId, uploadedForThisJob } = input;
  if (!uploadedForThisJob && !(await canReuseStoredFile({ fileId: fileRecord.id, target, userId }, tx))) {
    return { kind: 'not_linkable' };
  }

  const insertedRows = await tx
    .insert(files)
    .values(fileRecord)
    .onConflictDoNothing()
    .returning({ id: files.id });

  const inserted = insertedRows.length > 0;
  if (!inserted) {
    const existing = await tx.query.files.findFirst({ where: eq(files.id, fileRecord.id) });
    if (!existing) {
      throw new Error('Failed to load existing file metadata');
    }
  }

  await linkOnExecutor(tx, target, fileRecord.id, userId);
  return { kind: 'saved', inserted };
}

export const attachmentUploadRepository = {
  canReuseStoredFile,
  saveFileRecordAndLink,
  saveFileRecordAndLinkInTx,
};
