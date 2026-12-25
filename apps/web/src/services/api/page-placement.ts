import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';

type Executor = Pick<typeof db, 'query'>;

/** The one answer for a folder a page can't be moved into, whichever reason it is. */
export const PLACEMENT_REFUSED = "That folder wasn't found in this drive, or you can't add pages to it";

/** Whether a page may sit here at all: the drive's root, or a page of the same drive that isn't in the trash. */
export async function isLivePlaceInDrive(executor: Executor, driveId: string, parentId: string | null): Promise<boolean> {
  if (parentId === null) return true;
  const parent = await executor.query.pages.findFirst({
    where: and(eq(pages.id, parentId), eq(pages.driveId, driveId), eq(pages.isTrashed, false)),
    columns: { id: true },
  });
  return parent !== undefined;
}

/**
 * May the caller put a page here? The place must be live and in the page's own drive, and the caller must be able to
 * create pages in it: edit on the folder, or on the drive for its root. Moving a page between drives is
 * movePagesToDrive's job, with its own rules.
 */
export async function mayPlacePage(
  place: { driveId: string; parentId: string | null },
  authorizeEdit: (pageOrDriveId: string) => Promise<boolean>,
): Promise<boolean> {
  return (await isLivePlaceInDrive(db, place.driveId, place.parentId)) && (await authorizeEdit(place.parentId ?? place.driveId));
}
