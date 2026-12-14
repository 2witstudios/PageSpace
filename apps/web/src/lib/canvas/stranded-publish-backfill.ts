/**
 * Backfill for #3127: take down publishes stranded by cross-drive moves made
 * before #3122.
 *
 * Before #3122, moving a published page to another drive left its
 * `published_pages` row on the drive it left, so the old drive kept serving a
 * frozen copy that the page's new drive can neither update nor unpublish.
 * #3122 unpublishes on every move from now on; this clears the rows that were
 * already stranded: `published_pages.drive_id <> pages.drive_id`.
 *
 * Each stranded page goes through `unpublishStrandedPage`, which shares the
 * takedown the author's unpublish and the move cleanup use, so its artifact,
 * root mirror and custom-domain copies are removed along with its row. After #3122 that path
 * also clears the old drive's root when that drive has no home page, which
 * covers a stranded page that was the drive's home page when it moved. Each
 * takedown is audited as `data.delete` / `unpublish` with reason
 * `stale_cross_drive_publish`. The old drive's sitemap, robots and 404 are
 * rebuilt once per drive at the end.
 *
 * Every row is checked again before its turn (for the log and the audit
 * fields), and `unpublishStrandedPage` checks once more under row locks in the
 * same transaction as the takedown, so a page moved back into its published
 * drive while the backfill runs keeps its publish. A rerun finds nothing left
 * to do.
 *
 * The thin CLI wrapper is `apps/web/scripts/backfill-stranded-publishes.ts`.
 */

export interface StrandedPublish {
  pageId: string;
  /** The drive the page is published under (where it is still served). */
  publishedDriveId: string;
  /** The drive the page lives in now. */
  currentDriveId: string;
}

export interface StrandedPublishAuditEvent {
  pageId: string;
  previousDriveId: string;
  currentDriveId: string;
}

export interface StrandedPublishBackfillDeps {
  /** Every stranded row, oldest publish first. */
  findStranded(): Promise<StrandedPublish[]>;
  /** The row as it stands now, or null once it is no longer stranded. */
  recheck(pageId: string): Promise<StrandedPublish | null>;
  /**
   * `unpublishStrandedPage` without the per-page site-file rebuild: reports
   * `unpublished: false` when the publish is gone or no longer stranded.
   */
  unpublish(pageId: string): Promise<{ unpublished: boolean }>;
  regenerateSiteFiles(driveId: string): Promise<void>;
  recordAudit(event: StrandedPublishAuditEvent): Promise<void>;
  log(line: string): void;
}

export interface StrandedPublishBackfillOptions {
  dryRun: boolean;
  /** Stop after this many rows (a smoke run before the full one). */
  limit?: number;
}

export interface StrandedPublishBackfillSummary {
  found: number;
  /** Stranded rows per drive they are still published under. */
  byDrive: Record<string, number>;
  unpublished: number;
  /** Rows that stopped being stranded (or vanished) before their turn. */
  skipped: number;
  failed: number;
  /** Pages taken down whose audit event could not be written. */
  auditFailed: number;
}

export const STRANDED_PUBLISH_REASON = 'stale_cross_drive_publish';

export async function runStrandedPublishBackfill(
  options: StrandedPublishBackfillOptions,
  deps: StrandedPublishBackfillDeps,
): Promise<StrandedPublishBackfillSummary> {
  const all = await deps.findStranded();
  const rows = options.limit === undefined ? all : all.slice(0, options.limit);

  const byDrive: Record<string, number> = {};
  for (const row of rows) {
    byDrive[row.publishedDriveId] = (byDrive[row.publishedDriveId] ?? 0) + 1;
  }
  const summary: StrandedPublishBackfillSummary = { found: rows.length, byDrive, unpublished: 0, skipped: 0, failed: 0, auditFailed: 0 };

  deps.log(`${options.dryRun ? '[DRY RUN] ' : ''}${rows.length} stranded publish(es) across ${Object.keys(byDrive).length} drive(s)`);
  for (const [driveId, count] of Object.entries(byDrive)) {
    deps.log(`  drive ${driveId}: ${count}`);
  }
  if (options.dryRun) {
    for (const row of rows) {
      deps.log(`  would unpublish page ${row.pageId} from drive ${row.publishedDriveId} (now in ${row.currentDriveId})`);
    }
    return summary;
  }

  const touchedDrives = new Set<string>();
  for (const listed of rows) {
    let row = listed;
    try {
      const current = await deps.recheck(listed.pageId);
      if (!current) {
        summary.skipped++;
        deps.log(`  skipped page ${row.pageId}: no longer stranded`);
        continue;
      }
      row = current;
      const result = await deps.unpublish(current.pageId);
      if (!result.unpublished) {
        summary.skipped++;
        deps.log(`  skipped page ${row.pageId}: already unpublished or no longer stranded`);
        continue;
      }
      touchedDrives.add(current.publishedDriveId);
      summary.unpublished++;
      deps.log(`  unpublished page ${current.pageId} from drive ${current.publishedDriveId}`);
    } catch (error) {
      summary.failed++;
      deps.log(`  FAILED page ${row.pageId}: ${describe(error)}`);
      continue;
    }
    try {
      await deps.recordAudit({
        pageId: row.pageId,
        previousDriveId: row.publishedDriveId,
        currentDriveId: row.currentDriveId,
      });
    } catch (error) {
      summary.auditFailed++;
      deps.log(`  AUDIT FAILED for unpublished page ${row.pageId}: ${describe(error)}`);
    }
  }

  for (const driveId of touchedDrives) {
    await deps.regenerateSiteFiles(driveId);
  }

  deps.log(`Done: ${summary.unpublished} unpublished, ${summary.skipped} skipped, ${summary.failed} failed, ${summary.auditFailed} audit write(s) failed`);
  return summary;
}

/** The error's class only: a message could carry row data. */
function describe(error: unknown): string {
  return error instanceof Error ? error.constructor.name || 'Error' : 'non-Error value thrown';
}
