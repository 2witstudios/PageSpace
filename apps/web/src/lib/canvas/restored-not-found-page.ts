import 'server-only';

import { loggers } from '@pagespace/lib/logging/logger-config';
import { mayPublishPage, type Publisher } from './can-publish';
import { chosenNotFoundPages } from './not-found-files';
import { regeneratePublishedSiteFiles } from './publish-page';

/**
 * Serve a chosen 404 page again once it is back from the trash, rendered with the file access of the person who
 * restored it. Only if they may publish it: otherwise the generic page stays until someone chooses or publishes it.
 *
 * Call it once the restore has committed. Never throws.
 */
export async function serveRestoredNotFoundPages(restoredIds: readonly string[], publisher: Publisher): Promise<void> {
  try {
    for (const page of await chosenNotFoundPages({ pageIds: restoredIds })) {
      if (await mayPublishPage(page, publisher)) await regeneratePublishedSiteFiles(page.driveId, { pageId: page.pageId, actor: publisher.actor });
    }
  } catch (error) {
    loggers.api.error('Could not serve a restored 404 page again; it is once someone chooses or publishes it', error as Error);
  }
}
