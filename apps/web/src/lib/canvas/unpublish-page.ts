import 'server-only';

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { resolvePrefixOwner } from '@pagespace/lib/organizations/published-visibility';
import { deletePageFromCustomHosts } from '@/lib/canvas/custom-domain-mirror';
import { clearPublishedHomeRoot, regeneratePublishedSiteFiles, regenerateSiteFilesInTurn } from '@/lib/canvas/publish-page';
import { withSiteLock } from '@/lib/canvas/site-lock';

export type UnpublishPageResult =
  | { unpublished: false }
  | { unpublished: true; driveId: string; path: string };

export interface UnpublishPageOptions {
  /**
   * Rebuild the publishing drive's sitemap/robots/404 afterwards (default true).
   * A caller unpublishing several pages of one drive passes false and
   * regenerates once per drive itself.
   */
  regenerateSiteFiles?: boolean;
}

/**
 * Take a published page off the web: its artifact, its root mirror when it is
 * serving as the drive's home page, its copies on every custom domain, and its
 * `published_pages` row.
 *
 * The one implementation behind `DELETE /api/pages/[pageId]/publish` (the
 * author unpublishing), the content-safety scoped takedown (an admin doing
 * it) and a cross-drive page move (the page left the drive it was published
 * under). Authorization and audit belong to the caller.
 *
 * Returns `{ unpublished: false }` when the page is not published, so a rerun
 * is a no-op. Throws when storage fails, with the row still in place, so the
 * caller never reports success while the page is still publicly reachable.
 */
export async function unpublishPage(pageId: string, options: UnpublishPageOptions = {}): Promise<UnpublishPageResult> {
  const published = await db.query.publishedPages.findFirst({
    where: eq(publishedPages.pageId, pageId),
    columns: { driveId: true },
  });
  if (!published) return { unpublished: false };
  // In turn with a publish or an address change, which may be moving the page's file.
  return withSiteLock(published.driveId, () => unpublishInTurn(pageId, options));
}

async function unpublishInTurn(pageId: string, options: UnpublishPageOptions): Promise<UnpublishPageResult> {
  const row = await db.query.publishedPages.findFirst({
    where: eq(publishedPages.pageId, pageId),
    columns: { id: true, artifactKey: true, driveId: true, path: true },
  });

  if (!row) return { unpublished: false };

  await takeDown(db, pageId, row);

  // Rebuild the drive's sitemap so it no longer advertises the route we just
  // removed (and refresh robots/404 alongside it). Best-effort — the page is
  // already unpublished and the row deleted.
  if (options.regenerateSiteFiles !== false) {
    await regenerateSiteFilesInTurn(row.driveId);
  }

  return { unpublished: true, driveId: row.driveId, path: row.path };
}

/**
 * Unpublish a page only while its publish is still stranded: published under a
 * drive the page has since moved out of (the #3127 backfill).
 *
 * The check and the takedown run in one transaction holding `FOR UPDATE` locks
 * on the page row and the publish row, so a move or a republish cannot land
 * between them: a page moved back into its published drive, or republished
 * from its new drive, keeps its publish. A move started meanwhile waits for the
 * takedown to commit. A storage failure rolls back, so the row stays for a
 * retry, as in `unpublishPage`.
 *
 * Returns `{ unpublished: false }` when the page or its publish is gone, or the
 * publish is no longer stranded.
 */
export async function unpublishStrandedPage(
  pageId: string,
  options: UnpublishPageOptions = {},
): Promise<UnpublishPageResult> {
  const row = await db.transaction(async (tx) => {
    const [page] = await tx
      .select({ driveId: pages.driveId })
      .from(pages)
      .where(eq(pages.id, pageId))
      .for('update');
    if (!page) return null;

    const [published] = await tx
      .select({
        id: publishedPages.id,
        artifactKey: publishedPages.artifactKey,
        driveId: publishedPages.driveId,
        path: publishedPages.path,
      })
      .from(publishedPages)
      .where(eq(publishedPages.pageId, pageId))
      .for('update');
    if (!published || published.driveId === page.driveId) return null;

    await takeDown(tx, pageId, published);
    return published;
  });

  if (!row) return { unpublished: false };

  if (options.regenerateSiteFiles !== false) {
    await regeneratePublishedSiteFiles(row.driveId);
  }

  return { unpublished: true, driveId: row.driveId, path: row.path };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

interface PublishRow {
  artifactKey: string;
  driveId: string;
  path: string;
}

/** Remove the artifact, root mirror, custom-domain copies and the row. */
async function takeDown(executor: Executor, pageId: string, row: PublishRow): Promise<void> {
  // If this page is serving the drive's root it was also mirrored there. Clear
  // that mirror BEFORE deleting the DB row so a failed root delete surfaces as
  // an error with the row still present — i.e. the unpublish is retryable and
  // never reports success while the page is still publicly reachable at the root.
  const site = await executor.query.drives.findFirst({
    where: eq(drives.id, row.driveId),
    columns: { homePageId: true, publishSubdomain: true },
  });
  const isHomePage = site ? await servesDriveRoot(executor, row.driveId, site.homePageId, pageId) : false;
  const { buildPublishedKey, deletePublishedArtifact } = await import('@/lib/canvas/published-storage');
  // The record can name an address the drive doesn't have (any more). Another drive's file may be there by now.
  const recordedOwner = await resolvePrefixOwner(row.artifactKey.split('/')[1] ?? '', executor);
  if (!recordedOwner || recordedOwner.driveId === row.driveId) await deletePublishedArtifact(row.artifactKey);
  // Then the page is served from the drive's present address too.
  const presentKey = site?.publishSubdomain ? buildPublishedKey(site.publishSubdomain, row.path) : null;
  if (presentKey && presentKey !== row.artifactKey) await deletePublishedArtifact(presentKey);
  if (isHomePage) {
    await clearPublishedHomeRoot(row.driveId);
  }
  // Remove the page artifact (and root mirror) from every active custom-domain
  // host prefix before deleting the DB row. A failure throws, so the row stays:
  // it is all that says where the copy is.
  await deletePageFromCustomHosts({ driveId: row.driveId, pageId, path: row.path, isHomePage, required: true });
  await executor.delete(publishedPages).where(eq(publishedPages.pageId, pageId));
}

/**
 * Whether the drive's root (subdomain and default custom-host roots) may be
 * serving this page's bytes, so unpublishing it must clear the root.
 *
 * True when the page is the drive's home page. Also true when the drive has NO
 * home page and the page no longer lives in the drive: that is a page whose
 * publish record outlived a move out of the drive, and the move cleared the
 * drive's `homePageId` if the page was its home. Clearing the root then is
 * always safe — a drive without a home page serves nothing at its root — and
 * it covers a retry after a cleanup that failed part way, when nothing records
 * any more that the page was the home page. A drive that has since been given
 * a different home page keeps its root.
 */
async function servesDriveRoot(executor: Executor, driveId: string, homePageId: string | null, pageId: string): Promise<boolean> {
  if (homePageId) return homePageId === pageId;

  const page = await executor.query.pages.findFirst({
    where: eq(pages.id, pageId),
    columns: { driveId: true },
  });
  return page?.driveId !== driveId;
}
