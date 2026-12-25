import 'server-only';

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { withCanPublish } from './can-publish';
import { chosenNotFoundPages } from './not-found-files';
import { regeneratePublishedSiteFiles } from './publish-page';

/**
 * Serve a chosen 404 page again once it is back from the trash, rendered with the file access of the person who
 * restored it. Only if they may publish it: otherwise the generic page stays until someone chooses or publishes it.
 *
 * Call it once the restore has committed. Never throws.
 */
export async function serveRestoredNotFoundPages(
  restoredIds: readonly string[],
  { actor, canEdit }: { actor: AccessActor; canEdit: (pageId: string) => Promise<boolean> },
): Promise<void> {
  try {
    for (const { pageId, driveId } of await chosenNotFoundPages([...restoredIds])) {
      const [drive] = await withCanPublish(
        await db.select({ kind: drives.kind, orgId: drives.orgId }).from(drives).where(eq(drives.id, driveId)),
      );
      if (drive?.canPublish && (await canEdit(pageId))) await regeneratePublishedSiteFiles(driveId, { pageId, actor });
    }
  } catch (error) {
    loggers.api.error('Could not serve a restored 404 page again; it is once someone chooses or publishes it', error as Error);
  }
}
