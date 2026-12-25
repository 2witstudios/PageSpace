import 'server-only';

import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNotNull, isNull, ne, or } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { publishedNotFoundFiles } from '@pagespace/db/schema/published-pages';

export interface NotFoundFile {
  pageId: string;
  driveId: string;
  /** The address (subdomain or custom host) whose 404.html it is. */
  prefix: string;
}

/**
 * What the 404.html at an address was made from: a page of the drive's, nothing of the drive's (null: the generic page,
 * or a file another drive left there), or not known (undefined).
 */
export async function notFoundFileSource(driveId: string, prefix: string): Promise<string | null | undefined> {
  const [file] = await db
    .select({ pageId: publishedNotFoundFiles.pageId, driveId: publishedNotFoundFiles.driveId })
    .from(publishedNotFoundFiles)
    .where(eq(publishedNotFoundFiles.prefix, prefix));
  return file && file.driveId !== driveId ? null : file?.pageId;
}

/**
 * Record what the 404.html at an address was made from (null: the generic page). In the drive's turn, right AFTER the
 * file: when writing the file fails, the record still says what is there.
 */
export async function recordNotFoundFile(driveId: string, prefix: string, pageId: string | null): Promise<void> {
  const file = { driveId, pageId, updatedAt: new Date() };
  await db.insert(publishedNotFoundFiles).values({ prefix, ...file }).onConflictDoUpdate({ target: publishedNotFoundFiles.prefix, set: file });
}

/** The same for a 404.html copied from another address of the drive. */
export async function recordNotFoundCopy(driveId: string, from: string, to: string): Promise<void> {
  const source = await notFoundFileSource(driveId, from);
  if (source !== undefined) await recordNotFoundFile(driveId, to, source);
  else await db.delete(publishedNotFoundFiles).where(eq(publishedNotFoundFiles.prefix, to));
}

/** The pages chosen as a 404 page, by their drive or by one of its domains, among these or in this drive. */
export async function chosenNotFoundPages(among: { pageIds: readonly string[] } | { driveId: string }): Promise<{ pageId: string; driveId: string }[]> {
  if ('pageIds' in among && among.pageIds.length === 0) return [];
  const asked = 'pageIds' in among ? inArray(pages.id, [...among.pageIds]) : eq(pages.driveId, among.driveId);
  return db
    .selectDistinct({ pageId: pages.id, driveId: pages.driveId })
    .from(pages)
    .innerJoin(drives, eq(drives.id, pages.driveId))
    .leftJoin(customDomains, eq(customDomains.driveId, drives.id))
    .where(and(asked, or(eq(drives.notFoundPageId, pages.id), eq(customDomains.publishNotFoundPageId, pages.id))));
}

/**
 * The hosts of the drive that chose a 404 page of their own and serve another one: it waits to be chosen again or
 * published. For each host, whether the chosen page is in the trash.
 */
export async function hostsWaitingForNotFoundPage(driveId: string): Promise<Map<string, { inTrash: boolean }>> {
  const rows = await db
    .select({ hostname: customDomains.hostname, isTrashed: pages.isTrashed })
    .from(customDomains)
    .innerJoin(publishedNotFoundFiles, eq(publishedNotFoundFiles.prefix, customDomains.hostname))
    .leftJoin(pages, eq(pages.id, customDomains.publishNotFoundPageId))
    .where(and(
      eq(customDomains.driveId, driveId),
      or(ne(publishedNotFoundFiles.pageId, customDomains.publishNotFoundPageId), and(isNull(publishedNotFoundFiles.pageId), isNotNull(customDomains.publishNotFoundPageId))),
    ));
  return new Map(rows.map(({ hostname, isTrashed }) => [hostname, { inTrash: isTrashed === true }]));
}

/**
 * Every address whose 404.html may be made from one of these pages: where the page is chosen (a drive's subdomain and
 * hosts, or a host's own choice), and where the file is recorded as made from it, whatever is chosen now.
 */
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

  // Only at an address the drive still has: another drive's file may be there by now.
  const made = await db
    .selectDistinct({ pageId: publishedNotFoundFiles.pageId, driveId: publishedNotFoundFiles.driveId, prefix: publishedNotFoundFiles.prefix })
    .from(publishedNotFoundFiles)
    .innerJoin(drives, eq(drives.id, publishedNotFoundFiles.driveId))
    .leftJoin(customDomains, eq(customDomains.driveId, drives.id))
    .where(and(
      inArray(publishedNotFoundFiles.pageId, pageIds),
      or(eq(publishedNotFoundFiles.prefix, drives.publishSubdomain), eq(publishedNotFoundFiles.prefix, customDomains.hostname)),
    ));
  for (const { pageId, driveId, prefix } of made) {
    if (pageId && !files.some((file) => file.pageId === pageId && file.prefix === prefix)) files.push({ pageId, driveId, prefix });
  }
  return files;
}
