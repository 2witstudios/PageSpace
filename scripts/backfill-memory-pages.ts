import 'dotenv/config';
import { getMigrationDb } from '@pagespace/db/db';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { and, asc, eq, gt, isNotNull, isNull, or } from '@pagespace/db/operators';
import {
  moveProfileToMemoryPages,
  MEMORY_FIELDS,
  type MemoryField,
} from '@pagespace/lib/memory/memory-pages';

/**
 * One-shot backfill: move every existing user's personalization profile out of
 * the `user_personalization` text columns and into pages in their Home drive.
 *
 * One person's move is `moveProfileToMemoryPages`, which also runs when they sign in or open the personalization
 * settings. This script is for everyone who does neither: until then their pages do not exist, and nightly memory has
 * nowhere to write.
 *
 * Safe to re-run: text goes only into a page nobody has written to, and its column is cleared with it. A field whose
 * page already has content keeps both, so such a person is scanned, and reported as skipped, on every run.
 *
 * Usage:
 *   bun scripts/backfill-memory-pages.ts --dry-run
 *   bun scripts/backfill-memory-pages.ts
 */

const BATCH_SIZE = 200;

/** Legacy column on `user_personalization` holding each field's content. */
const LEGACY_COLUMN = {
  bio: 'bio',
  writingStyle: 'writingStyle',
  rules: 'rules',
} as const;

export interface BackfillSummary {
  scanned: number;
  /** Users that had at least one field copied into a page. */
  migrated: number;
  /** Individual field pages that received content. */
  fieldsCopied: number;
  /** Fields skipped because the target page already had content. */
  fieldsSkippedNonEmpty: number;
  /** Users whose columns were all empty — pages provisioned, nothing to copy. */
  emptyProfiles: number;
  failed: number;
}

export async function runBackfill({
  dryRun = false,
}: { dryRun?: boolean } = {}): Promise<BackfillSummary> {
  const db = getMigrationDb();
  const summary: BackfillSummary = {
    scanned: 0,
    migrated: 0,
    fieldsCopied: 0,
    fieldsSkippedNonEmpty: 0,
    emptyProfiles: 0,
    failed: 0,
  };

  console.log(`${dryRun ? '[DRY RUN] ' : ''}Backfilling personalization into Memory pages\n`);

  // Keyset pagination on the personalization row id. Unlike the starter-skills
  // backfill this predicate is NOT mutated by the loop (no stamp column), but
  // keyset is still the right walk: an OFFSET over a table taking concurrent
  // inserts can skip rows.
  let cursor = '';
  for (;;) {
    const batch = await db
      .select({
        id: userPersonalization.id,
        userId: userPersonalization.userId,
        driveId: drives.id,
        bio: userPersonalization.bio,
        writingStyle: userPersonalization.writingStyle,
        rules: userPersonalization.rules,
        bioPageId: userPersonalization.bioPageId,
        writingStylePageId: userPersonalization.writingStylePageId,
        rulesPageId: userPersonalization.rulesPageId,
      })
      .from(userPersonalization)
      .innerJoin(users, eq(users.id, userPersonalization.userId))
      .innerJoin(drives, and(eq(drives.ownerId, users.id), eq(drives.kind, 'HOME')))
      .where(
        and(
          gt(userPersonalization.id, cursor),
          // Rows that still need work. This asks TWO questions, and the second
          // one is the important one:
          //
          //   1. pointers missing  → pages have never been provisioned
          //   2. legacy column still holds content → content has not been moved
          //
          // (2) is not implied by (1). The settings screen used to give a
          // pointerless profile EMPTY pages, so a user who opened Settings
          // before this ran may have all four pointers set and all
          // three columns still full. Selecting on pointers alone skipped
          // exactly those users — permanently, since the pointers never go back
          // to null — while the read path had already switched to the (empty)
          // pages. Their memory silently stopped being injected and nothing
          // would ever have copied it across.
          //
          // A migrated row is excluded by both arms: its pointers are set AND
          // its columns were cleared in the same transaction that filled the
          // pages. Only a row whose text was kept, because its page has content
          // of its own, stays on the list.
          or(
            isNull(userPersonalization.memoryFolderId),
            isNull(userPersonalization.bioPageId),
            isNull(userPersonalization.writingStylePageId),
            isNull(userPersonalization.rulesPageId),
            isNotNull(userPersonalization.bio),
            isNotNull(userPersonalization.writingStyle),
            isNotNull(userPersonalization.rules),
          ),
        ),
      )
      .orderBy(asc(userPersonalization.id))
      .limit(BATCH_SIZE);

    if (batch.length === 0) break;
    cursor = batch[batch.length - 1].id;

    for (const row of batch) {
      summary.scanned++;

      const populated = MEMORY_FIELDS.filter((field) => (row[LEGACY_COLUMN[field]] ?? '').trim());

      if (dryRun) {
        if (populated.length === 0) {
          summary.emptyProfiles++;
        } else {
          summary.migrated++;
          summary.fieldsCopied += populated.length;
          console.log(`  user ${row.userId}: would copy ${populated.join(', ')}`);
        }
        continue;
      }

      try {
        // One transaction per user: a failure isolates to that user rather than
        // rolling back a whole batch of unrelated migrations.
        const { copied, kept } = await db.transaction((tx) => moveProfileToMemoryPages(row.userId, row.driveId, tx));
        summary.fieldsSkippedNonEmpty += kept.length;

        if (populated.length === 0) {
          summary.emptyProfiles++;
        } else if (copied.length > 0) {
          summary.migrated++;
          summary.fieldsCopied += copied.length;
          console.log(`  user ${row.userId}: copied ${copied.join(', ')}`);
        }
      } catch (error) {
        summary.failed++;
        console.error(`  user ${row.userId}: FAILED`, error);
      }
    }

    console.log(`  …${summary.scanned} profiles scanned`);
  }

  console.log(
    `\nDone${dryRun ? ' (dry run — nothing written)' : ''}. ` +
      `${summary.scanned} profile(s) scanned, ${summary.migrated} migrated, ` +
      `${summary.fieldsCopied} field(s) copied, ` +
      `${summary.fieldsSkippedNonEmpty} skipped (page already had content), ` +
      `${summary.emptyProfiles} empty, ${summary.failed} failed.`,
  );
  return summary;
}

// Only run when invoked directly (not when imported by tests).
if (import.meta.main) {
  runBackfill({ dryRun: process.argv.includes('--dry-run') })
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Backfill failed:', error);
      process.exit(1);
    });
}
