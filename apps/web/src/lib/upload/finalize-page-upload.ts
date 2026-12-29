import { createId } from '@paralleldrive/cuid2';
import { and, eq, isNull } from '@pagespace/db/operators';
import { db } from '@pagespace/db/db';
import { pages } from '@pagespace/db/schema/core';
import { files, filePages } from '@pagespace/db/schema/storage';
import { PageType } from '@pagespace/lib/utils/enums';
import { canLinkExistingFileRow } from '@pagespace/lib/services/upload-validation';
import { audit, auditRequest } from '@pagespace/lib/audit/audit-log';
import { getActorInfo, logFileActivity } from '@pagespace/lib/monitoring/activity-logger';

/**
 * How stored bytes become a FILE page: one claim, link and audit behaviour for
 * the single-PUT path (/api/upload/complete) and the multipart one
 * (finalize-large-upload.ts).
 */

// Thrown inside the completion transaction to roll it back when the caller is
// trying to link a content-addressed blob they neither uploaded nor reference
// (H3 cross-tenant claim).
export class CrossTenantClaimError extends Error {
  constructor() {
    super('Cross-tenant file claim rejected');
    this.name = 'CrossTenantClaimError';
  }
}

// The transaction executor passed to db.transaction's callback — also satisfied
// by `db` itself. resolveUploadPosition takes this so the sibling reads run on
// the same transactional client as the insert.
type Executor = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Resolve the fractional `position` for a newly uploaded page among its
 * siblings. Ported from the legacy multipart route so drop-between-nodes
 * ordering in the page tree survives the direct-to-S3 cutover. An unknown
 * afterNodeId or no position falls back to appending at the end of the list.
 *
 * Runs on the caller's transaction executor so the read and the subsequent
 * insert share one transaction (a stricter isolation level then serializes
 * concurrent inserts into the same sibling list; under READ COMMITTED two
 * simultaneous appends can still tie, which fractional ordering tolerates).
 */
async function resolveUploadPosition(
  tx: Executor,
  parentId: string | null,
  position: 'before' | 'after' | null | undefined,
  afterNodeId: string | null | undefined,
): Promise<number> {
  const parentWhere = parentId ? eq(pages.parentId, parentId) : isNull(pages.parentId);
  // Match the page tree, which only renders non-trashed siblings, so the
  // fractional math is computed against the same set the user sees.
  const siblingWhere = and(parentWhere, eq(pages.isTrashed, false));

  // Common case (plain append): a single indexed lookup of the last sibling.
  const appendToEnd = async (): Promise<number> => {
    const lastPage = await tx.query.pages.findFirst({
      where: siblingWhere,
      orderBy: (p, { desc }) => [desc(p.position)],
    });
    return lastPage ? lastPage.position + 1 : 0;
  };

  if ((position !== 'before' && position !== 'after') || !afterNodeId) {
    return appendToEnd();
  }

  // Resolve the target from the sibling set itself, so an afterNodeId that
  // belongs to a different parent (or doesn't exist) falls back to appending
  // rather than landing at an arbitrary position.
  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const siblings = await tx.query.pages.findMany({
    where: siblingWhere,
    orderBy: (p, { asc }) => [asc(p.position)],
  });
  const targetIndex = siblings.findIndex((s) => s.id === afterNodeId);
  if (targetIndex === -1) return appendToEnd();

  const target = siblings[targetIndex];

  if (position === 'before') {
    // Anchor below the target when it's the first sibling, so we don't collide
    // with a first sibling sitting at position 0 ((0 + 0) / 2 === 0).
    const prevPos = targetIndex > 0 ? siblings[targetIndex - 1].position : target.position - 1;
    return (prevPos + target.position) / 2;
  }

  const nextSibling = siblings[targetIndex + 1];
  const nextPos = nextSibling ? nextSibling.position : target.position + 2;
  return (target.position + nextPos) / 2;
}

interface NewPageRecord {
  id: string;
  title: string;
  type: (typeof PageType)[keyof typeof PageType];
  content: string;
  processingStatus: string;
  position: number;
  driveId: string;
  parentId: string | null;
  fileSize: number;
  mimeType: string;
  originalFileName: string;
  filePath: string;
  contentHash: string;
  fileMetadata: Record<string, string | number | boolean | undefined>;
  createdAt: Date;
  updatedAt: Date;
}

function buildPageRecord(params: {
  contentHash: string;
  driveId: string;
  title: string;
  originalName: string;
  mimeType: string;
  fileSize: number;
  userId: string;
  parentId?: string | null;
  position: number;
}): NewPageRecord {
  return {
    id: createId(),
    title: params.title,
    type: PageType.FILE,
    content: '',
    processingStatus: 'pending',
    position: params.position,
    driveId: params.driveId,
    parentId: params.parentId ?? null,
    fileSize: params.fileSize,
    mimeType: params.mimeType,
    originalFileName: params.originalName,
    // Store the raw content hash — the processor reads filePath directly as the
    // content hash (SELECT "filePath" as "contentHash"). The S3 key is derived
    // from the hash at read time via buildS3Key / generatePresignedUrl.
    filePath: params.contentHash,
    contentHash: params.contentHash,
    fileMetadata: {
      uploadedAt: new Date().toISOString(),
      uploadedBy: params.userId,
      originalName: params.originalName,
      contentHash: params.contentHash,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

export type UploadedPageRow = typeof pages.$inferSelect;

/**
 * Claim the bytes and create their page, in the caller's transaction. Throws
 * CrossTenantClaimError, which must roll it back.
 */
export async function createUploadedPageInTx(tx: Executor, input: {
  contentHash: string;
  driveId: string;
  title: string;
  originalName: string;
  mimeType: string;
  fileSize: number;
  userId: string;
  parentId: string | null;
  position: 'before' | 'after' | null | undefined;
  afterNodeId: string | null | undefined;
  callerAlreadyReferences: boolean;
  /** The server hashed bytes uploaded for this job. False when the upload step was skipped. */
  uploadedForThisJob: boolean;
  /** See canLinkExistingFileRow: only the multipart verification job may say so. */
  serverHashedCallersBytes?: boolean;
}): Promise<{ page: UploadedPageRow; fileWasInserted: boolean }> {
  const { contentHash, driveId, mimeType, fileSize, userId, parentId } = input;
  // H3 (race-proof): claim the content-addressed `files` row FIRST. The first
  // completion to insert it owns the blob (createdBy). If a row already exists,
  // linking is allowed only when the caller owns it, already references the
  // hash or proved possession — otherwise this is a cross-tenant claim (incl. a
  // presign→complete race where another tenant created the object).
  const insertedFiles = await tx
    .insert(files)
    .values({
      id: contentHash,
      driveId,
      sizeBytes: fileSize,
      mimeType,
      storagePath: contentHash,
      createdBy: userId,
    })
    .onConflictDoNothing()
    .returning({ id: files.id });
  const fileWasInserted = insertedFiles.length > 0;

  let ownedByCaller = false;
  if (!fileWasInserted) {
    const existing = await tx.query.files.findFirst({
      where: eq(files.id, contentHash),
      columns: { createdBy: true },
    });
    ownedByCaller = existing?.createdBy === userId;
  }

  // Being first to insert the row counts only for bytes uploaded for this job:
  // with the upload skipped, the stored object is somebody else's.
  if (!canLinkExistingFileRow({
    fileWasInserted: fileWasInserted && input.uploadedForThisJob,
    ownedByCaller,
    callerAlreadyReferences: input.callerAlreadyReferences,
    serverHashedCallersBytes: input.serverHashedCallersBytes,
  })) {
    throw new CrossTenantClaimError();
  }

  // Compute position inside the transaction so the sibling read and the
  // insert share one transactional snapshot.
  const position = await resolveUploadPosition(tx, parentId, input.position, input.afterNodeId);
  const [page] = await tx.insert(pages).values(buildPageRecord({
    contentHash, driveId, title: input.title, originalName: input.originalName, mimeType, fileSize, userId, parentId, position,
  })).returning();

  await tx
    .insert(filePages)
    .values({ fileId: contentHash, pageId: page.id, linkedBy: userId, linkSource: 'presigned-upload' })
    .onConflictDoUpdate({
      target: [filePages.fileId, filePages.pageId],
      set: { linkedBy: userId, linkedAt: new Date(), linkSource: 'presigned-upload' },
    });

  return { page, fileWasInserted };
}

/** The audit event and activity entry of a file page just created. `request` is absent when a job created it. */
export async function recordPageUpload(input: {
  request?: Request;
  userId: string;
  driveId: string;
  pageId: string;
  contentHash: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
}): Promise<void> {
  const { request, userId, driveId, pageId, contentHash } = input;
  const event = {
    eventType: 'data.write' as const,
    userId,
    resourceType: 'file',
    resourceId: contentHash,
    details: { driveId, pageId },
  };
  if (request) auditRequest(request, event);
  else audit(event);

  const actorInfo = await getActorInfo(userId);
  logFileActivity(
    userId,
    'upload',
    { fileId: contentHash, fileName: input.fileName, fileType: input.mimeType, fileSize: input.fileSize, driveId, pageId },
    actorInfo,
  );
}
