import { findOrphanedFileRecords, removeOrphanedFile } from '@pagespace/lib/compliance/file-cleanup/orphan-detector';
import { createSystemFileDeleteToken } from '@pagespace/lib/services/validated-service-token';
import { findBlockedHashes } from '@pagespace/lib/content-safety/blocklist';
import { updateStorageUsage, computeStorageCreditOnUnlink, findDriveBillingFactsMap } from '@pagespace/lib/services/storage-limits';

type Database = typeof import('@pagespace/db/db').db;

const PROCESSOR_URL = process.env.PROCESSOR_URL || 'http://processor:3003';

/** The content hash inside a storage path (a bare hash, or `files/<hash>/original`). */
function hashOfStoragePath(storagePath: string | null): string | undefined {
  return storagePath?.split('/').filter(Boolean).find((segment) => /^[a-f0-9]{64}$/i.test(segment));
}

export interface ReapResult {
  orphansFound: number;
  physicalFilesDeleted: number;
  dbRecordsDeleted: number;
  failedPhysicalDeletes: string[];
}

export interface ReapOptions {
  /**
   * Restrict the orphan scan to these file IDs. Pass the files a just-deleted
   * subtree referenced so a user-facing delete reaps only its own files instead
   * of sweeping the whole table inline. An empty array reaps nothing; omitting
   * it scans every file (the weekly cron's global sweep).
   */
  fileIds?: string[];
}

/**
 * What asks the processor to delete a file's bytes and cache. Bytes that are gone
 * already count as deleted. The token is made first: that takes a connection,
 * which must not be waited for while the removal holds one.
 */
async function storedFileDeletion(contentHash: string): Promise<() => Promise<boolean>> {
  const { token } = await createSystemFileDeleteToken({ contentHash, expiresIn: '2m' });
  return async () => {
    const response = await fetch(`${PROCESSOR_URL}/api/files/${contentHash}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) console.warn(`[ReapOrphans] Failed to delete physical file ${contentHash}: ${response.status}`);
    return response.ok;
  };
}

/**
 * Detect orphaned file records and reclaim them: delete the stored bytes, delete
 * the record, and give the space back to whoever it was billed to.
 *
 * Shared by the weekly cron and the daily trash purge (global sweep) AND a
 * permanent delete from the trash, so a user who deletes files frees their cap
 * immediately. User-facing callers pass `fileIds` to bound the work to their own
 * subtree.
 *
 * Each file is asked about again and removed under locks (removeOrphanedFile).
 * The space is given back together with the record that THIS call removes, so two
 * runs at once can't do it twice; a file that could not be removed keeps its record and
 * its space for the next run. A record without a storagePath never had bytes, so
 * nothing is given back for it.
 */
export async function reapOrphanedFiles(database: Database, options?: ReapOptions): Promise<ReapResult> {
  const orphans = await findOrphanedFileRecords(
    database as Parameters<typeof findOrphanedFileRecords>[0],
    options?.fileIds,
  );

  if (orphans.length === 0) {
    return { orphansFound: 0, physicalFilesDeleted: 0, dbRecordsDeleted: 0, failedPhysicalDeletes: [] };
  }

  let physicalFilesDeleted = 0;
  let dbRecordsDeleted = 0;
  const failedPhysicalDeletes: string[] = [];

  // A hash on the content blocklist belongs to its takedown: only the takedown
  // deletes its objects, after preserving a copy (it may still be waiting to).
  // The reaper never asks for those bytes to be deleted. The row itself is an
  // ordinary orphan and is still reaped, so the uploader's quota is released.
  const heldHashes = await findBlockedHashes(orphans.flatMap((orphan) => hashOfStoragePath(orphan.storagePath) ?? []));

  // WAL-9, O-9: an org drive's bytes never charged a person, so they are never credited
  // back to one either. Read once for every orphan's drive.
  const driveFacts = await findDriveBillingFactsMap(orphans.flatMap((o) => (o.driveId ? [o.driveId] : [])));

  // One at a time, each finished before the next: whatever stops a run, the files
  // before it are gone and paid back, and the next run finds the rest.
  for (const orphan of orphans) {
    const contentHash = hashOfStoragePath(orphan.storagePath)?.toLowerCase();
    if (orphan.storagePath && !contentHash) {
      console.warn(`[ReapOrphans] Orphan ${orphan.id} has malformed storagePath (no valid content hash): ${orphan.storagePath}`);
      failedPhysicalDeletes.push(orphan.id);
      continue;
    }

    // computeStorageCreditOnUnlink (M8) centralizes the rules: credit the payer the
    // bytes billed (a personal drive's owner, a drive-less attachment's uploader),
    // and nobody for a record whose bytes were never stored. It is given back with
    // the record, in one transaction: reconcile-storage counts records, and would
    // otherwise pay back a file that is gone and not yet credited a second time.
    const credit = computeStorageCreditOnUnlink({
      createdBy: orphan.createdBy,
      drive: orphan.driveId ? (driveFacts.get(orphan.driveId) ?? null) : null,
      sizeBytes: orphan.sizeBytes,
      deletedByThisCall: true,
      hadPhysicalBlob: orphan.storagePath !== null,
    });

    let refused = false;
    try {
      const deleteBytes = contentHash && !heldHashes.has(contentHash) ? await storedFileDeletion(contentHash) : null;
      const gone = await removeOrphanedFile(
        database as Parameters<typeof removeOrphanedFile>[0],
        { id: orphan.id, contentHash: contentHash ?? null },
        deleteBytes && (async () => {
          refused = !(await deleteBytes());
          return !refused;
        }),
        async (tx) => {
          if (credit) await updateStorageUsage(credit.userId, credit.deltaBytes, { driveId: orphan.driveId ?? undefined, eventType: 'delete' }, tx);
        },
      );
      if (gone) {
        dbRecordsDeleted++;
        if (deleteBytes) physicalFilesDeleted++;
      } else if (refused) {
        failedPhysicalDeletes.push(orphan.id);
      }
    } catch (error) {
      failedPhysicalDeletes.push(orphan.id);
      console.warn(`[ReapOrphans] Error removing ${orphan.id}; the next run tries again:`, error);
    }
  }

  return {
    orphansFound: orphans.length,
    physicalFilesDeleted,
    dbRecordsDeleted,
    failedPhysicalDeletes,
  };
}
