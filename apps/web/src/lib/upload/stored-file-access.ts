import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { files } from '@pagespace/db/schema/storage';
import { canUserAccessFile } from '@pagespace/lib/permissions/file-access';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

/**
 * Whether every one of these stored files exists and is one the sender can open.
 * A message names its files by ID, so the ID alone must not be enough.
 */
export async function canAttachStoredFiles(actor: AccessActor, fileIds: readonly string[]): Promise<boolean> {
  const unique = [...new Set(fileIds)];
  if (unique.length === 0) return true;
  const rows = await db
    .select({ id: files.id, driveId: files.driveId })
    .from(files)
    .where(inArray(files.id, unique))
    .limit(unique.length);
  if (rows.length !== unique.length) return false;
  const allowed = await Promise.all(rows.map((file) => canUserAccessFile(actor, file.id, file.driveId)));
  return allowed.every(Boolean);
}
