import 'server-only';

import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { customDomains } from '@pagespace/db/schema/custom-domains';

export interface NotFoundFile {
  pageId: string;
  driveId: string;
  /** The address (subdomain or custom host) whose 404.html it is. */
  prefix: string;
}

/** Every address whose 404.html is made from one of these pages: a drive's subdomain and hosts, or a host's own choice. */
export async function notFoundFilesFrom(pageIds: string[]): Promise<NotFoundFile[]> {
  if (pageIds.length === 0) return [];
  const files: NotFoundFile[] = [];

  const chosenByDomain = await db
    .select({ pageId: customDomains.publishNotFoundPageId, driveId: customDomains.driveId, prefix: customDomains.hostname })
    .from(customDomains)
    .where(inArray(customDomains.publishNotFoundPageId, pageIds));
  for (const { pageId, driveId, prefix } of chosenByDomain) if (pageId) files.push({ pageId, driveId, prefix });

  const chosenByDrive = await db
    .select({ pageId: drives.notFoundPageId, driveId: drives.id, subdomain: drives.publishSubdomain })
    .from(drives)
    .where(inArray(drives.notFoundPageId, pageIds));
  for (const { pageId, driveId, subdomain } of chosenByDrive) {
    if (!pageId) continue;
    if (subdomain) files.push({ pageId, driveId, prefix: subdomain });
    const hosts = await db
      .select({ hostname: customDomains.hostname, own: customDomains.publishNotFoundPageId })
      .from(customDomains)
      .where(eq(customDomains.driveId, driveId));
    for (const { hostname, own } of hosts) if (!own) files.push({ pageId, driveId, prefix: hostname });
  }
  return files;
}
