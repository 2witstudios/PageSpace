import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { filePages, files } from '@pagespace/db/schema/storage';
import { canUserAccessFile } from '@pagespace/lib/permissions/file-access';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import type { AuthResult } from '@/lib/auth';
import { isLimitedToDrives } from '@/lib/auth/account-level-read';
import { getPrincipalBatchPagePermissions } from '@/lib/auth/principal-permissions';

/** Pages checked before giving up and asking for the upload, which always works. */
const MAX_PAGES_CHECKED = 100;

/**
 * Whether every one of these stored files exists and is one the sender may post in
 * this channel: already attached here, or one they can open. A message names its
 * files by ID, so the ID alone must not be enough.
 */
export async function canAttachStoredFiles(
  actor: AccessActor,
  channelPageId: string,
  fileIds: readonly string[],
): Promise<boolean> {
  const unique = [...new Set(fileIds)];
  if (unique.length === 0) return true;
  const [rows, links] = await Promise.all([
    db.select({ id: files.id, driveId: files.driveId }).from(files).where(inArray(files.id, unique)).limit(unique.length),
    db
      .select({ fileId: filePages.fileId })
      .from(filePages)
      .where(and(inArray(filePages.fileId, unique), eq(filePages.pageId, channelPageId)))
      .limit(unique.length),
  ]);
  if (rows.length !== unique.length) return false;
  const attachedHere = new Set(links.map((link) => link.fileId));
  const allowed = await Promise.all(
    rows.map((file) => attachedHere.has(file.id) || canUserAccessFile(actor, file.id, file.driveId)),
  );
  return allowed.every(Boolean);
}

/**
 * Whether an upload to this drive may reuse bytes that are already stored: the
 * caller stored them, or can see a page in the drive that shows them. A credential
 * limited to some drives does not speak for everything its owner stored, so for
 * one only a page it can see counts.
 */
export async function canReuseDriveFile(auth: AuthResult, contentHash: string, driveId: string): Promise<boolean> {
  if (!isLimitedToDrives(auth)) {
    const [file] = await db.select({ createdBy: files.createdBy }).from(files).where(eq(files.id, contentHash)).limit(1);
    if (file?.createdBy === auth.userId) return true;
  }
  const candidates = await db
    .select({ id: pages.id })
    .from(pages)
    .where(and(
      eq(pages.contentHash, contentHash),
      eq(pages.driveId, driveId),
      eq(pages.type, 'FILE'),
      eq(pages.isTrashed, false),
    ))
    .limit(MAX_PAGES_CHECKED);
  if (candidates.length === 0) return false;
  const permissions = await getPrincipalBatchPagePermissions(auth, candidates.map((page) => page.id));
  return candidates.some((page) => permissions.get(page.id)?.canView === true);
}
