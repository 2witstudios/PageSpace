/**
 * Which pages the account export may carry: the ones the subject can open.
 *
 * A live page is openable when the subject can view it (the shared batch resolver decides). A page in the trash is
 * openable only by the owner and the admins of its drive, who can restore it. The answer is about the subject, whoever
 * runs the export, so the person's own download and the operator's bundle carry the same pages. A check that fails
 * throws: the export is complete or it fails.
 */
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { getGrantedViewablePages } from '../../permissions/permissions';
import { loadUserDriveRelationships } from '../../permissions/drive-relationship-loader';

/** How many ids one query binds. */
const EXPORT_ID_CHUNK = 500;

export function chunkIds(ids: Iterable<string>): string[][] {
  const unique = [...new Set(ids)];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += EXPORT_ID_CHUNK) chunks.push(unique.slice(i, i + EXPORT_ID_CHUNK));
  return chunks;
}

/** Pages sorted by whether the subject can open them. An id with no page is in neither set. */
export interface ExportPageAccess {
  open: ReadonlySet<string>;
  closed: ReadonlySet<string>;
}

export interface ExportPageAccessOptions {
  /** The subject is being handed these pages: org power opening a PRIVATE drive is recorded, as opening it does (ORG-4). */
  audit?: boolean;
}

export async function resolveExportPageAccess(
  userId: string,
  pageIds: Iterable<string>,
  { audit = false }: ExportPageAccessOptions = {},
): Promise<ExportPageAccess> {
  const open = new Set<string>();
  const closed = new Set<string>();
  const administered = new Map<string, boolean>();

  for (const ids of chunkIds(pageIds)) {
    const rows = await db
      .select({ id: pages.id, driveId: pages.driveId, isTrashed: pages.isTrashed })
      .from(pages)
      .where(inArray(pages.id, ids));

    const viewable = await getGrantedViewablePages(
      userId,
      rows.filter((row) => !row.isTrashed).map((row) => row.id),
      { throwOnError: true, audit },
    );
    const trashDrives = [...new Set(rows.filter((row) => row.isTrashed).map((row) => row.driveId))];
    await loadAdministered(userId, trashDrives.filter((id) => !administered.has(id)), administered, audit);

    for (const row of rows) {
      const canOpen = row.isTrashed ? administered.get(row.driveId) === true : viewable.has(row.id);
      (canOpen ? open : closed).add(row.id);
    }
  }
  return { open, closed };
}

/** The pages of `driveIds` the subject can open. */
export async function openPagesInDrives(
  userId: string,
  driveIds: readonly string[],
  options: ExportPageAccessOptions = {},
): Promise<string[]> {
  const ids: string[] = [];
  for (const chunk of chunkIds(driveIds)) {
    const rows = await db.select({ id: pages.id }).from(pages).where(inArray(pages.driveId, chunk));
    for (const row of rows) ids.push(row.id);
  }
  return [...(await resolveExportPageAccess(userId, ids, options)).open];
}

/** Records for each drive whether the subject owns or administers it. */
async function loadAdministered(
  userId: string,
  driveIds: string[],
  administered: Map<string, boolean>,
  audit: boolean,
): Promise<void> {
  if (driveIds.length === 0) return;
  const rows = await db
    .select({ id: drives.id, ownerId: drives.ownerId, orgId: drives.orgId, orgVisibility: drives.orgVisibility })
    .from(drives)
    .where(inArray(drives.id, driveIds));
  const relationships = await loadUserDriveRelationships(userId, rows, { audit });
  for (const [driveId, { isOwner, membership }] of relationships) {
    administered.set(driveId, isOwner || membership?.role === 'ADMIN');
  }
}
