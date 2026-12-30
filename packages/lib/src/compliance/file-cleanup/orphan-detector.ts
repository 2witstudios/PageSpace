import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { bytesAreNeeded, isContentBeingStored, lockContent } from '../../services/multipart-uploads';
import type { DrizzleTx } from '../../services/storage-repository';

export interface OrphanedFile {
  id: string;
  storagePath: string | null;
  driveId: string | null;
  sizeBytes: number;
  createdBy: string | null;
}

type DB = NodePgDatabase<Record<string, unknown>>;

// Shared predicate for "is file `f` referenced anywhere". Every fragment below
// assumes the base `files` row is aliased `f`. Kept as one definition so
// findOrphanedFileRecords, isFileOrphaned, and removeOrphanedFile's recheck
// can't silently drift from each other the way isFileOrphaned previously did
// (it was missing the sibling-blob guard findOrphanedFileRecords already had).
const REFERENCE_JOINS = sql`
  LEFT JOIN file_pages fp ON fp."fileId" = f.id
  LEFT JOIN channel_messages cm ON cm."fileId" = f.id
  LEFT JOIN pages p ON p."filePath" = f."storagePath" AND p."filePath" IS NOT NULL
  LEFT JOIN file_conversations fc ON fc."fileId" = f.id
  LEFT JOIN direct_messages dm ON dm."fileId" = f.id AND dm."isActive" = true
  LEFT JOIN channel_message_attachments cma ON cma."fileId" = f.id
  LEFT JOIN direct_message_attachments dma ON dma."fileId" = f.id
    AND EXISTS (
      SELECT 1 FROM direct_messages dma_m
      WHERE dma_m.id = dma."messageId" AND dma_m."isActive" = true
    )
`;

const IS_UNREFERENCED = sql`
  fp."fileId" IS NULL
  AND cm."fileId" IS NULL
  AND p.id IS NULL
  AND fc."fileId" IS NULL
  AND dm."fileId" IS NULL
  AND cma."fileId" IS NULL
  AND dma."fileId" IS NULL
  AND NOT EXISTS (SELECT 1 FROM pages hp WHERE hp."contentHash" = f.id)
  AND NOT EXISTS (SELECT 1 FROM pages ip WHERE ip."filePath" = f.id)
  AND NOT EXISTS (SELECT 1 FROM drive_backup_files bf WHERE bf."fileId" = f.id)
  AND NOT EXISTS (SELECT 1 FROM drive_backup_files bp WHERE bp."storagePath" = f."storagePath")
  AND NOT EXISTS (
    SELECT 1 FROM content_cases cc
    WHERE cc.content_hash = COALESCE(lower(substring(f."storagePath" from '[0-9a-fA-F]{64}')), f.id)
      AND cc.status IN ('reported', 'open', 'awaiting_evidence')
  )
`;

// Content-addressed storage means one physical blob may back multiple file
// records (same storagePath). A row is only truly reclaimable when every
// sibling sharing that storagePath also has no live references.
const NO_LIVE_SIBLING_SHARES_BLOB = sql`
  (
    f."storagePath" IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM files other_f
      WHERE other_f."storagePath" = f."storagePath"
        AND other_f.id != f.id
        AND (
          EXISTS (SELECT 1 FROM file_pages WHERE "fileId" = other_f.id)
          OR EXISTS (SELECT 1 FROM channel_messages WHERE "fileId" = other_f.id)
          OR EXISTS (SELECT 1 FROM file_conversations WHERE "fileId" = other_f.id)
          OR EXISTS (SELECT 1 FROM direct_messages WHERE "fileId" = other_f.id AND "isActive" = true)
          OR EXISTS (SELECT 1 FROM channel_message_attachments WHERE "fileId" = other_f.id)
          OR EXISTS (
            SELECT 1 FROM direct_message_attachments dma
            JOIN direct_messages dma_m ON dma_m.id = dma."messageId"
            WHERE dma."fileId" = other_f.id AND dma_m."isActive" = true
          )
        )
    )
  )
`;

/**
 * Find file records with zero references across all linkage tables.
 *
 * A file is orphaned when:
 * 1. No filePages rows reference it by fileId
 * 2. No channelMessages reference it (via fileId, or via a
 *    channel_message_attachments row)
 * 3. No pages reference it (via filePath = storagePath pattern)
 * 4. No fileConversations rows reference it by fileId (DM-attached files)
 * 5. No live (isActive=true) directMessages reference it (via fileId) — soft-deleted
 *    DM messages must not keep files alive, otherwise their storage never reclaims.
 * 6. No drive backup lists it, and no unfinished content case is about its bytes
 * 7. No other live file record shares the same storagePath — protects content-addressed
 *    blobs that are still needed by a sibling file record referenced via any linkage path.
 *
 * Content-addressed storage means one physical blob may back multiple file records
 * (same storagePath). We only treat a record as orphaned when every sibling sharing
 * that storagePath also has no live references.
 *
 * When `restrictToFileIds` is provided, only those file records are considered
 * (all the same reference + content-addressed sibling checks still apply). This
 * lets a user-facing delete reap just the files its subtree orphaned instead of
 * sweeping the whole table inline. An empty array reaps nothing; `undefined`
 * scans every file (the weekly cron's behaviour).
 */
export async function findOrphanedFileRecords(
  database: DB,
  restrictToFileIds?: string[],
): Promise<OrphanedFile[]> {
  if (restrictToFileIds && restrictToFileIds.length === 0) return [];

  const idFilter = restrictToFileIds
    ? sql` AND f.id = ANY(${sql.param(restrictToFileIds)}::text[])`
    : sql``;

  const result = await database.execute(sql`
    SELECT f.id, f."storagePath", f."driveId", f."sizeBytes", f."createdBy"
    FROM files f
    ${REFERENCE_JOINS}
    WHERE ${IS_UNREFERENCED}${idFilter}
      AND ${NO_LIVE_SIBLING_SHARES_BLOB}
  `);

  return (result.rows as Array<{
    id: string;
    storagePath: string | null;
    driveId: string | null;
    sizeBytes: string | number;
    createdBy: string | null;
  }>).map(row => ({
    id: row.id,
    storagePath: row.storagePath,
    driveId: row.driveId,
    sizeBytes: typeof row.sizeBytes === 'string' ? parseInt(row.sizeBytes, 10) : row.sizeBytes,
    createdBy: row.createdBy,
  }));
}

/**
 * Check if a single file is orphaned (has zero references).
 */
export async function isFileOrphaned(database: DB, fileId: string): Promise<boolean> {
  const result = await database.execute(sql`
    SELECT 1
    FROM files f
    ${REFERENCE_JOINS}
    WHERE f.id = ${fileId}
      AND ${IS_UNREFERENCED}
      AND ${NO_LIVE_SIBLING_SHARES_BLOB}
    LIMIT 1
  `);

  return result.rows.length > 0;
}

/**
 * Remove one orphaned file: its stored bytes, then its record. Returns whether it
 * did; false when something needs the file by now.
 *
 * The scan that found it may be long past, so everything is asked again here,
 * under two locks held to the end:
 *  - the content lock, which an upload takes before it puts bytes in their served
 *    place. An upload of the same bytes either comes first and is seen, or waits
 *    and stores them again;
 *  - the `files` row, which a message takes before it refers to a file. The check
 *    is a statement of its own after the lock: one that waited for the lock
 *    inside the check would still see what was there before the wait.
 *
 * The bytes go first. If this stops in between, the record is still there for the
 * next run to find, and removing bytes that are gone already succeeds. The other
 * way round would leave bytes in storage that nothing knows about.
 *
 * `removeBytes` returns false when storage could not confirm the removal: the
 * record then stays too. Null for a record whose bytes are not to be removed.
 * `afterwards` runs in the same transaction, for what has to happen exactly when
 * the record goes; if it fails, the record stays for the next run.
 */
export async function removeOrphanedFile(
  database: DB,
  file: { id: string; contentHash: string | null },
  removeBytes: (() => Promise<boolean>) | null,
  afterwards?: (tx: DrizzleTx) => Promise<void>,
): Promise<boolean> {
  return database.transaction(async (transaction) => {
    const tx = transaction as unknown as DrizzleTx;
    if (file.contentHash) await lockContent(tx, file.contentHash);
    await tx.execute(sql`SELECT 1 FROM files WHERE id = ${file.id} FOR UPDATE`);
    if (file.contentHash && (await isContentBeingStored(tx, file.contentHash))) return false;
    if (!(await isFileOrphaned(transaction as unknown as DB, file.id))) return false;
    if (removeBytes && !(await removeBytes())) return false;
    const deleted = await tx.execute(sql`DELETE FROM files WHERE id = ${file.id}`);
    if (!deleted.rowCount) return false;
    await afterwards?.(tx);
    return true;
  });
}

/** Whether nothing refers to a hash at all: no record, page, backup or unfinished content case, and no upload is storing it. */
export async function isContentUnused(database: DB, contentHash: string): Promise<boolean> {
  // Uploads first: one lets go only after its record can be seen.
  if (await isContentBeingStored(database as unknown as DrizzleTx, contentHash)) return false;
  const { rows: [answer] } = await database.execute<{ needed: boolean }>(sql`
    SELECT ${bytesAreNeeded(contentHash)} OR EXISTS (
      SELECT 1 FROM content_cases cc
      WHERE cc.content_hash = ${contentHash} AND cc.status IN ('reported', 'open', 'awaiting_evidence')
    ) AS needed
  `);
  return answer?.needed === false;
}

/**
 * Remove stored bytes that never got a record, which no clean-up would find.
 * Returns false, leaving them, when something needs them. Under the content lock,
 * so whoever stores the same bytes meanwhile either is seen or stores them again.
 */
export async function removeUnusedContent(database: DB, contentHash: string, removeBytes: () => Promise<unknown>): Promise<boolean> {
  return database.transaction(async (transaction) => {
    await lockContent(transaction as unknown as DrizzleTx, contentHash);
    if (!(await isContentUnused(transaction as unknown as DB, contentHash))) return false;
    await removeBytes();
    return true;
  });
}
