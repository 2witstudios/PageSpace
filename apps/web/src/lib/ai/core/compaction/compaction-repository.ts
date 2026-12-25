import { db } from '@pagespace/db/db';
import { and, eq, sql } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { conversationCompactions, type SelectConversationCompaction } from '@pagespace/db/schema/ai-compaction';

export type CompactionStateRow = SelectConversationCompaction;

/**
 * Scope for compaction reads/invalidation. The composite PK (conversationId, source)
 * allows page and global compaction rows to coexist for the same conversationId.
 * Per-page isolation (when source = 'page') is still enforced by a pageId predicate
 * since pageId is nullable and not part of the PK.
 */
export interface CompactionScope {
  source: 'page' | 'global';
  /** The owning page for source 'page'; null/undefined for 'global'. */
  pageId?: string | null;
}

export interface UpsertCompactionParams {
  conversationId: string;
  source: 'page' | 'global';
  pageId?: string | null;
  summary: string;
  summaryTokens: number;
  compactedUpToMessageId: string | null;
  compactedUpToCreatedAt: Date | null;
  summarizerModel: string;
  lastCompactedAt: Date;
  expectedVersion: number | null;
}

/** The module `db`, or a caller's open transaction. */
type Executor = Pick<typeof db, 'select' | 'insert' | 'update'>;

/**
 * Lock the conversation's row, then run a first insert of its summary, both in `tx`.
 *
 * The lock comes first because an undo takes the same row first and writes the summary after. An insert that went
 * ahead without it would hold the summary's key and wait for the undo, which waits for that key. The key-share lock is
 * the one the insert's foreign key takes anyway, so it does not hold up a message being saved.
 *
 * A summary belongs to its conversation's row: when the chat has been removed meanwhile there is nothing left to
 * summarise, and no row is stored (0).
 */
async function insertFirst(tx: Executor, values: typeof conversationCompactions.$inferInsert): Promise<number> {
  const [conversation] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.id, values.conversationId))
    .for('key share');
  if (!conversation) return 0;
  const inserted = await tx.insert(conversationCompactions).values(values).onConflictDoNothing();
  return inserted.rowCount ?? 0;
}

export async function getState(
  conversationId: string,
  scope: CompactionScope
): Promise<CompactionStateRow | null> {
  const conditions = [
    eq(conversationCompactions.conversationId, conversationId),
    eq(conversationCompactions.source, scope.source),
  ];
  if (scope.source === 'page' && scope.pageId) {
    conditions.push(eq(conversationCompactions.pageId, scope.pageId));
  }
  const [row] = await db
    .select()
    .from(conversationCompactions)
    .where(and(...conditions));
  return row ?? null;
}

export async function upsertState(params: UpsertCompactionParams): Promise<boolean> {
  const {
    conversationId,
    source,
    pageId,
    summary,
    summaryTokens,
    compactedUpToMessageId,
    compactedUpToCreatedAt,
    summarizerModel,
    lastCompactedAt,
    expectedVersion,
  } = params;

  if (expectedVersion === null) {
    // First insert — onConflictDoNothing: the composite PK (conversationId, source)
    // ensures a concurrent insert for the same scope loses; a different scope's row
    // is a distinct key slot and is unaffected.
    const inserted = await db.transaction((tx) => insertFirst(tx, {
      conversationId,
      source,
      pageId: pageId ?? null,
      summary,
      summaryTokens,
      compactedUpToMessageId,
      compactedUpToCreatedAt,
      summarizerModel,
      lastCompactedAt,
      summaryVersion: 1,
    }));
    return inserted > 0;
  }

  // Version-guarded CAS update, scoped to the writer's (source, pageId).
  // Composite PK ensures only this scope's row is reachable by conversationId + source.
  const updateConditions = [
    eq(conversationCompactions.conversationId, conversationId),
    eq(conversationCompactions.summaryVersion, expectedVersion),
    eq(conversationCompactions.source, source),
  ];
  if (source === 'page' && pageId) {
    updateConditions.push(eq(conversationCompactions.pageId, pageId));
  }
  const result = await db
    .update(conversationCompactions)
    .set({
      source,
      pageId: pageId ?? null,
      summary,
      summaryTokens,
      compactedUpToMessageId,
      compactedUpToCreatedAt,
      summarizerModel,
      lastCompactedAt,
      summaryVersion: sql`${conversationCompactions.summaryVersion} + 1`,
      updatedAt: new Date(),
    })
    .where(and(...updateConditions));
  return (result.rowCount ?? 0) > 0;
}

/**
 * Invalidate compaction state by writing an empty-state TOMBSTONE — not a delete.
 *
 * Why a tombstone: if a first compaction is in flight when a pre-pointer message
 * is edited/deleted, a plain DELETE is a no-op (no row exists yet) and the
 * pending null-version insert would land a stale summary afterwards. The
 * tombstone makes that pending insert hit the composite-PK conflict
 * (onConflictDoNothing → lost race) and bumps the version so any pending CAS
 * update misses too.
 *
 * A tombstone row reads as "no compaction": empty summary, null pointers — the
 * context builder sends the full tail. The next over-threshold compaction
 * overwrites it through the normal version-guarded path.
 *
 * Cross-scope isolation: the composite PK (conversationId, source) means each
 * scope owns its own key slot. Tombstoning 'page' never touches the 'global'
 * row for the same conversationId, and vice versa.
 */
export async function invalidate(
  conversationId: string,
  scope: CompactionScope,
  executor?: Executor,
): Promise<void> {
  if (!executor) return db.transaction((tx) => invalidate(conversationId, scope, tx));

  // Step 1: claim the (conversationId, source) composite key slot for this scope
  // if no row exists yet. A pending first-compaction insert that arrives later
  // hits this conflict and loses. A different scope's row is a distinct key slot
  // and is unaffected — scopes are independently owned.
  // A chat already removed takes its summaries with it, so there is nothing to claim.
  await insertFirst(executor, {
    conversationId,
    source: scope.source,
    pageId: scope.pageId ?? null,
    summary: '',
    summaryTokens: 0,
    compactedUpToMessageId: null,
    compactedUpToCreatedAt: null,
    summarizerModel: 'invalidated',
    lastCompactedAt: null,
    summaryVersion: 1,
  });

  // Step 2: clear + version-bump the row, scoped to OUR (source, pageId) only.
  // Covers the pre-existing-row case (kills any pending CAS update via the
  // bump) and is a harmless extra bump on the row step 1 just inserted.
  // All interleavings with a concurrent compaction are safe: its insert loses
  // to step 1's row, and its CAS update either lands before step 2 (then gets
  // cleared) or after (version mismatch — discarded).
  const clearConditions = [
    eq(conversationCompactions.conversationId, conversationId),
    eq(conversationCompactions.source, scope.source),
  ];
  if (scope.source === 'page' && scope.pageId) {
    clearConditions.push(eq(conversationCompactions.pageId, scope.pageId));
  }
  await executor
    .update(conversationCompactions)
    .set({
      summary: '',
      summaryTokens: 0,
      compactedUpToMessageId: null,
      compactedUpToCreatedAt: null,
      summarizerModel: 'invalidated',
      summaryVersion: sql`${conversationCompactions.summaryVersion} + 1`,
      updatedAt: new Date(),
    })
    .where(and(...clearConditions));
}

/**
 * Take undone messages out of the summary, inside the undo's own transaction.
 *
 * A summary that reaches `fromCreatedAt` (the first undone message) may quote what was undone, so it is cleared and
 * the next compaction writes a new one from the messages that are left. An older summary stays, with its version
 * raised: a compaction still running may have read the undone messages, and its write now loses.
 */
export async function dropUndoneFromSummary(
  executor: Executor,
  conversationId: string,
  scope: CompactionScope,
  fromCreatedAt: Date,
): Promise<void> {
  const own = and(
    eq(conversationCompactions.conversationId, conversationId),
    eq(conversationCompactions.source, scope.source),
  );
  const [state] = await executor
    .select({ upTo: conversationCompactions.compactedUpToCreatedAt })
    .from(conversationCompactions)
    .where(own)
    .for('update');
  if (!state?.upTo || state.upTo >= fromCreatedAt) {
    await invalidate(conversationId, scope, executor);
    return;
  }
  await executor
    .update(conversationCompactions)
    .set({ summaryVersion: sql`${conversationCompactions.summaryVersion} + 1`, updatedAt: new Date() })
    .where(own);
}
