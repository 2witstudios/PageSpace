/**
 * Backfill (#3127): unpublish `published_pages` rows stranded by cross-drive
 * moves made before #3122, i.e. rows whose page now lives in a different
 * drive than the row's `drive_id`. Each one goes through
 * `unpublishStrandedPage`, which re-checks the row under row locks and then
 * shares `unpublishPage`'s takedown, so its artifact, root mirror and
 * custom-domain copies are removed with the row,
 * and is audited as `data.delete` / `unpublish`, reason
 * `stale_cross_drive_publish`. The logic and its tests live in
 * `../src/lib/canvas/stranded-publish-backfill.ts`; this file only wires the
 * database, storage and audit log to it.
 *
 * Run from apps/web against ONE tenant's database at a time, with the same
 * DATABASE_URL and publish-storage env the web app uses there (the storage env
 * is what lets it delete the served copies). Dry run first: it prints the
 * stranded rows per drive and changes nothing.
 *
 *   cd apps/web && bun run backfill:stranded-publishes --dry-run
 *   cd apps/web && bun run backfill:stranded-publishes
 *
 * Options:
 *   --dry-run   count and list the stranded rows; change nothing
 *   --limit N   handle only the first N rows (a smoke run before the full one)
 *
 * The script's own lines name page and drive ids and error class names only,
 * never content or error messages. The shared publish helpers it calls still
 * write their usual operational warnings through the app logger (as they do in
 * the web app), which can include an error message or a published path.
 * Safe to rerun: a page already unpublished, or moved back into its published
 * drive, is skipped.
 * Exits 1 when any row failed or any audit write failed.
 *
 * `bun run` adds `--conditions react-server` (the app modules import
 * `server-only`) and the `@/*` alias override (see tsconfig.census.json).
 */

import { db } from '@pagespace/db/db';
import { and, asc, eq, ne } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { securityAudit } from '@pagespace/lib/audit/security-audit';
import { sanitizeAuditDetails } from '@pagespace/lib/audit/sanitize-audit-details';
import { unpublishStrandedPage } from '@/lib/canvas/unpublish-page';
import { regeneratePublishedSiteFiles } from '@/lib/canvas/publish-page';
import {
  runStrandedPublishBackfill,
  STRANDED_PUBLISH_REASON,
  type StrandedPublish,
  type StrandedPublishBackfillOptions,
} from '@/lib/canvas/stranded-publish-backfill';

function parseArgs(argv: readonly string[]): StrandedPublishBackfillOptions {
  const options: StrandedPublishBackfillOptions = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split('=', 2);
    if (flag === '--dry-run' && inline === undefined) {
      options.dryRun = true;
    } else if (flag === '--limit') {
      const raw = inline ?? argv[++i];
      if (raw === undefined || !/^[1-9]\d*$/.test(raw)) throw new Error('--limit needs a positive integer');
      options.limit = Number(raw);
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return options;
}

async function selectStranded(pageId?: string): Promise<StrandedPublish[]> {
  const mismatch = ne(publishedPages.driveId, pages.driveId);
  return db
    .select({
      pageId: publishedPages.pageId,
      publishedDriveId: publishedPages.driveId,
      currentDriveId: pages.driveId,
    })
    .from(publishedPages)
    .innerJoin(pages, eq(pages.id, publishedPages.pageId))
    .where(pageId === undefined ? mismatch : and(mismatch, eq(publishedPages.pageId, pageId)))
    .orderBy(asc(publishedPages.publishedAt), asc(publishedPages.id));
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const summary = await runStrandedPublishBackfill(options, {
    findStranded: () => selectStranded(),
    recheck: async (pageId) => (await selectStranded(pageId))[0] ?? null,
    unpublish: (pageId) => unpublishStrandedPage(pageId, { regenerateSiteFiles: false }),
    regenerateSiteFiles: regeneratePublishedSiteFiles,
    // Awaited rather than the fire-and-forget `audit()`, so the process does
    // not exit before the event is written and a failed write is counted.
    recordAudit: ({ pageId, previousDriveId, currentDriveId }) =>
      securityAudit.logEvent({
        eventType: 'data.delete',
        resourceType: 'page',
        resourceId: pageId,
        serviceId: 'backfill-stranded-publishes',
        details: sanitizeAuditDetails({
          operation: 'unpublish',
          reason: STRANDED_PUBLISH_REASON,
          previousDriveId,
          targetDriveId: currentDriveId,
        }),
      }),
    log: (line) => console.log(line),
  });
  return summary.failed > 0 || summary.auditFailed > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error('Backfill aborted:', error instanceof Error ? error.constructor.name : 'non-Error value thrown');
    process.exit(1);
  },
);
