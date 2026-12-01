import 'dotenv/config';
import { describeError, exitCodeFor, parseArgs as parseBackfillArgs, type CliArgs } from './lib/backfill-cli';
import { getMigrationDb } from '@pagespace/db/db';
import { pages } from '@pagespace/db/schema/core';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { and, asc, eq, gt, inArray, lt, or, sql } from '@pagespace/db/operators';
import { BUILTIN_AGENTS, builtinAgentToolsVersion } from '@pagespace/lib/agents/builtin-agents';
import { reconcileImagoAgentTools } from '@pagespace/lib/agents/provision-imago-agents';

/**
 * One-shot backfill for existing Imago pages (SLP-3.1, SLP-3.6):
 *
 *   1. **Dreaming on.** See below.
 *   2. **The wakeup and agent-message tools.** An Imago page provisioned before
 *      SLP-1/SLP-2 stores an explicit `enabledTools` allowlist without
 *      `schedule_wakeup`, `watch`, `list_wakeups`, `cancel_wakeup` and
 *      `notify_user`. For each user whose Imago pointer is below the registry's
 *      tool version, this runs the same reconcile sign-in runs
 *      (`reconcileImagoAgentTools`): the missing tools are appended to a
 *      non-null allowlist (never removed, never reordered) and the pointer's
 *      `toolsVersion` is recorded, so the step happens once per version and a
 *      tool the owner removes afterwards stays removed. It takes the same
 *      user-row lock sign-in takes, so it is safe beside live sign-ins.
 *
 * Dreaming:
 *
 * New Imago pages are created with `dreamEnabled = true` by
 * `provisionImagoAgents`, but pages provisioned before the column existed
 * carry its default, false. This script turns it on for each live Imago page
 * (a `user_builtin_agents` pointer whose registry definition dreams) that is
 * still off — except where the owner has already made a choice: a page whose
 * activity log records a change to `dreamEnabled` (the agent settings toggle
 * writes one through the page mutation path) is left exactly as its owner set
 * it, so a run after someone switched Imago's dreaming off never switches it
 * back on.
 *
 * Only the flag is written. It is not part of the page's state hash, so the
 * revision, hash and activity chain are untouched, as for a column default.
 *
 * Safe to re-run: the work list is re-derived from the database on every run
 * (pages still off, with no owner choice recorded) and the update repeats that
 * predicate, so a re-run, or a run racing the owner's toggle, never overrides
 * a choice. Output names pages by id only. Any failure makes the exit code 1.
 *
 * Usage:
 *   bun scripts/backfill-imago-dreams.ts --dry-run
 *   bun scripts/backfill-imago-dreams.ts [--batch-size 500] [--limit N]
 */

const DEFAULT_BATCH_SIZE = 500;

/** The registry keys whose agents dream by default. */
const DREAMING_KEYS = BUILTIN_AGENTS.filter((agent) => agent.dreamEnabled).map((agent) => agent.key);

export interface BackfillOptions {
  dryRun?: boolean;
  batchSize?: number;
  limit?: number;
}

export interface BackfillSummary {
  dryRun: boolean;
  /** Users whose Imago pointer is below the registry's tool version. */
  toolsUsersScanned: number;
  /** Imago pages that gained tools (a dry run counts none). */
  toolsPagesUpdated: number;
  toolsFailed: number;
  toolsFailedUserIds: string[];
  /** After a real run: users still below the tool version (null on a dry run). */
  toolsRemaining: number | null;
  /** Live Imago pages found with dreaming off and no owner choice recorded. */
  scanned: number;
  /** Of those, pages this run turned on. */
  enabled: number;
  failed: number;
  failedPageIds: string[];
  /** After a real run: Imago pages still off with no owner choice (null on a dry run). */
  remaining: number | null;
}

/**
 * The owner has chosen for this page: an activity entry records a change to
 * `dreamEnabled` (qualified by hand, as drizzle drops the table name from a
 * column interpolated into a single-table select).
 */
const ownerChose = sql<boolean>`EXISTS (
  SELECT 1 FROM "activity_logs" al
  WHERE al."pageId" = "pages"."id" AND al."updatedFields" ? 'dreamEnabled'
)`;

const needsWork = and(
  inArray(userBuiltinAgents.key, DREAMING_KEYS),
  eq(pages.isTrashed, false),
  eq(pages.dreamEnabled, false),
  sql`NOT ${ownerChose}`,
);

export async function runBackfill({ dryRun = false, batchSize = DEFAULT_BATCH_SIZE, limit }: BackfillOptions = {}): Promise<BackfillSummary> {
  const db = getMigrationDb();
  const summary: BackfillSummary = {
    dryRun,
    toolsUsersScanned: 0,
    toolsPagesUpdated: 0,
    toolsFailed: 0,
    toolsFailedUserIds: [],
    toolsRemaining: null,
    scanned: 0,
    enabled: 0,
    failed: 0,
    failedPageIds: [],
    remaining: null,
  };
  await backfillTools(db, { dryRun, batchSize, limit }, summary);

  console.log(
    `${dryRun ? '[DRY RUN] ' : ''}Turning dreaming on for Imago pages (${DREAMING_KEYS.join(', ')}), ` +
      `batch size ${batchSize}${limit === undefined ? '' : `, limit ${limit}`}\n`,
  );

  // Keyset pagination on the page id: the update shrinks the predicate the
  // select filters on, so an OFFSET walk would skip pages.
  let cursor = '';
  for (;;) {
    const remaining = limit === undefined ? batchSize : Math.min(batchSize, limit - summary.scanned);
    if (remaining <= 0) break;

    const batch = await db
      .select({ pageId: pages.id })
      .from(userBuiltinAgents)
      .innerJoin(pages, eq(pages.id, userBuiltinAgents.pageId))
      .where(and(gt(pages.id, cursor), needsWork))
      .orderBy(asc(pages.id))
      .limit(remaining);
    if (batch.length === 0) break;
    cursor = batch[batch.length - 1].pageId;
    summary.scanned += batch.length;
    const ids = batch.map((row) => row.pageId);

    if (dryRun) {
      for (const id of ids) console.log(`  page ${id}: would turn dreaming on`);
      continue;
    }

    try {
      // The same predicate again: a toggle that landed after the select wins.
      const updated = await db
        .update(pages)
        .set({ dreamEnabled: true })
        .where(and(
          inArray(pages.id, ids),
          eq(pages.isTrashed, false),
          eq(pages.dreamEnabled, false),
          sql`NOT ${ownerChose}`,
        ))
        .returning({ id: pages.id });
      summary.enabled += updated.length;
      console.log(`  …${summary.scanned} page(s) scanned, ${summary.enabled} turned on`);
    } catch (error) {
      summary.failed += ids.length;
      summary.failedPageIds.push(...ids);
      console.error(`  batch after ${ids[0]}: FAILED — ${describeError(error)}`);
    }
  }

  if (!dryRun) {
    const [counts] = await db
      .select({ remaining: sql<number>`count(*)::int` })
      .from(userBuiltinAgents)
      .innerJoin(pages, eq(pages.id, userBuiltinAgents.pageId))
      .where(needsWork);
    summary.remaining = Number(counts?.remaining ?? 0);
  }

  const lines = [
    `\nDone${dryRun ? ' (dry run — nothing written)' : ''}.`,
    `  users below the tool version:  ${summary.toolsUsersScanned}`,
    `  Imago pages needing dreaming:  ${summary.scanned}`,
  ];
  if (!dryRun) {
    lines.push(
      `  Imago pages given tools:       ${summary.toolsPagesUpdated}`,
      `  tool reconciles failed:        ${summary.toolsFailed}`,
      `  still below the tool version:  ${summary.toolsRemaining}`,
    );
    if (summary.toolsFailed > 0) lines.push(`  failed user ids: ${summary.toolsFailedUserIds.join(', ')}`);
    lines.push(
      `  turned on:                     ${summary.enabled}`,
      `  failed:                        ${summary.failed}`,
      `  still off (no owner choice):   ${summary.remaining}`,
    );
    if (summary.failed > 0) lines.push(`  failed page ids: ${summary.failedPageIds.join(', ')}`);
  }
  console.log(lines.join('\n'));
  return summary;
}

/** Users whose pointer to a built-in agent is below that agent's registry tool version, keyset-paged by user id. */
function usersBelowToolsVersion() {
  return or(...BUILTIN_AGENTS.map((agent) => and(
    eq(userBuiltinAgents.key, agent.key),
    lt(userBuiltinAgents.toolsVersion, builtinAgentToolsVersion(agent)),
  )));
}

async function backfillTools(
  db: ReturnType<typeof getMigrationDb>,
  { dryRun, batchSize, limit }: { dryRun: boolean; batchSize: number; limit?: number },
  summary: BackfillSummary,
): Promise<void> {
  let cursor = '';
  for (;;) {
    const remaining = limit === undefined ? batchSize : Math.min(batchSize, limit - summary.toolsUsersScanned);
    if (remaining <= 0) break;
    // Live pages only, as the reconcile itself: a trashed Imago is recreated (and stamped) by the next sign-in.
    const batch = await db
      .selectDistinct({ userId: userBuiltinAgents.userId })
      .from(userBuiltinAgents)
      .innerJoin(pages, and(eq(pages.id, userBuiltinAgents.pageId), eq(pages.isTrashed, false)))
      .where(and(gt(userBuiltinAgents.userId, cursor), usersBelowToolsVersion()))
      .orderBy(asc(userBuiltinAgents.userId))
      .limit(remaining);
    if (batch.length === 0) break;
    cursor = batch[batch.length - 1].userId;
    for (const { userId } of batch) {
      summary.toolsUsersScanned++;
      if (dryRun) {
        console.log(`  user ${userId}: would reconcile Imago tools`);
        continue;
      }
      try {
        const result = await reconcileImagoAgentTools(userId, db);
        summary.toolsPagesUpdated += result.pageIds.length;
      } catch (error) {
        summary.toolsFailed++;
        summary.toolsFailedUserIds.push(userId);
        console.error(`  user ${userId}: tools FAILED — ${describeError(error)}`);
      }
    }
    console.log(`  …${summary.toolsUsersScanned} user(s) checked for tools`);
  }
  if (!dryRun) {
    const [counts] = await db
      .select({ remaining: sql<number>`count(DISTINCT ${userBuiltinAgents.userId})::int` })
      .from(userBuiltinAgents)
      .innerJoin(pages, and(eq(pages.id, userBuiltinAgents.pageId), eq(pages.isTrashed, false)))
      .where(usersBelowToolsVersion());
    summary.toolsRemaining = Number(counts?.remaining ?? 0);
  }
}

/** Exit 1 when any dreaming batch or tool reconcile failed. */
function exitCodeForSummary(summary: BackfillSummary): number {
  return exitCodeFor({ failed: summary.failed + summary.toolsFailed });
}

export { exitCodeFor, exitCodeForSummary };
export type { CliArgs };
export function parseArgs(argv: readonly string[]): CliArgs {
  return parseBackfillArgs(argv, DEFAULT_BATCH_SIZE);
}

// Only run when invoked directly (not when imported by tests).
if ((import.meta as ImportMeta & { main?: boolean }).main) {
  Promise.resolve()
    .then(() => runBackfill(parseArgs(process.argv.slice(2))))
    .then((summary) => process.exit(exitCodeForSummary(summary)))
    .catch((error) => {
      console.error(`Backfill failed: ${describeError(error)}`);
      process.exit(1);
    });
}
