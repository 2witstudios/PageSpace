import 'dotenv/config';
import { createId } from '@paralleldrive/cuid2';
import { getMigrationDb } from '@pagespace/db/db';
import { and, asc, eq, gt, inArray, isNull, sql, type SQL } from '@pagespace/db/operators';
import { agentMessageDeliveries } from '@pagespace/db/schema/agent-messages';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { conversationMoves, type PreviousSummaryState } from '@pagespace/db/schema/conversation-moves';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { personalRootWalletOf, wallets } from '@pagespace/db/schema/wallets';
import { lockImagoUser } from '@pagespace/lib/agents/imago-reach';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { pgErrorCode, retryOnDeadlock } from '@pagespace/lib/utils/pg-errors';
import { describeError, isDatabaseProblem, parseArgs as parseBackfillArgs } from './lib/backfill-cli';
import { withReadOnly, type ReadOnlyTx } from './lib/read-only';

/**
 * Moves the assistant chats that are on no page (`type = 'global'`) onto their owner's Imago page.
 *
 * One transaction per chat: it is moved whole or not at all. The messages are never written, and a fingerprint of them
 * and of everything else that stays is taken before and after; a difference takes the chat back and stops the run. What
 * a chat had before is in `conversation_moves`, which `--revert` reads.
 *
 * What is left to do is read from the data, so stopping and running again are safe. A chat in use is skipped and waits
 * for the next run. Each run first puts right what was written for a moved chat by a server that still took it for an
 * assistant chat, and removes the summaries of the old kind from every chat that is not one (`settleLateWrites`).
 *
 * It uses the schema and shared provisioning only, nothing of the web app's chat code.
 * Output: ids and counts, never a title, a text or an address.
 */

export const USAGE = `Move assistant chats that are on no page onto their owner's Imago page.

  bun scripts/move-global-conversations.ts --dry-run --all
  bun scripts/move-global-conversations.ts --user <id> [--user <id>]
  bun scripts/move-global-conversations.ts --all        only after a person has read the output of --dry-run --all
  bun scripts/move-global-conversations.ts --verify     read only; exits 1 while anything is left or wrong
  bun scripts/move-global-conversations.ts --revert --run <run id> [--user <id>] [--dry-run]

  --limit <n>       stop after n chats were moved (or put back)
  --batch-size <n>  people read at a time
  --as-run <id>     the id this move gets, when whoever starts it wants to know it first

Run it at a quiet hour, and not beside the retention or purge crons: it counts chats and messages before and after.
Chats in use are skipped: run it again until none is left, then --verify, and --verify once more some minutes later.
--revert needs a version of the app that still has assistant chats without a page.`;

const DEFAULT_BATCH_SIZE = 100;
/** The shortest key the encryption code accepts (`encryption-utils.ts`). */
const MIN_ENCRYPTION_KEY_LENGTH = 32;
/** The longest a stream sends a heartbeat (`STREAM_MAX_LIFETIME_MS` in the web app), less a margin. Its reply may go on after that. */
const HEARTBEAT_CAP_MINUTES = 58;
/** Twice the longest a stream may live: after that, its row was left by a crash. */
const STREAM_GONE_MINUTES = 120;

/** What counts as in use, in minutes. */
interface InUseRules {
  /** Since somebody wrote in the chat or changed it: a turn saves its message before its stream has a row. */
  quiet: number;
  /** Since a running reply's last heartbeat. */
  silent: number;
  /** Since a wakeup began to fire; null = for as long as it says so. */
  firing: number | null;
}
const BY_HAND: InUseRules = { quiet: 15, silent: STREAM_GONE_MINUTES, firing: null };
/**
 * An upgrade must not wait for what an app that was stopped left behind, so there the last sign of life decides. Two
 * minutes without a heartbeat is what the web app itself takes for a dead stream (`STREAM_HEARTBEAT_STALE_MS`).
 */
const UPGRADING: InUseRules = { quiet: 1, silent: 2, firing: 2 };
/** How long a run waits for a person's row. It holds nothing then, so nobody can be waiting for it. */
const PERSON_TIMEOUT = '5s';
/**
 * For the locks a write takes by itself (a foreign key, a unique index) once the person's row is held. A turn that holds
 * the chat may want that row next, and Postgres ends one of the two after its `deadlock_timeout`, 1 s by default: this
 * gives up long before, so it is never the turn. The locks the script asks for don't wait at all.
 */
const HELD_TIMEOUT = '20ms';
const noWait = { noWait: true } as const;

const LOCK_NOT_AVAILABLE = '55P03';
const DEADLOCK_DETECTED = '40P01';

/** Timestamps are stored as UTC without a zone. */
const utcNow = sql`(clock_timestamp() AT TIME ZONE 'UTC')`;

type MigrationDb = ReturnType<typeof getMigrationDb>;
type Tx = Parameters<Parameters<MigrationDb['transaction']>[0]>[0];
type Reader = Tx | ReadOnlyTx;

export const SKIP_REASONS = ['replying', 'recent', 'wakeup_firing', 'locked'] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

/** A chat came out of its move other than it went in. Nothing of it was stored. */
export class ChatChangedError extends Error {}

export interface MoveOptions {
  dryRun?: boolean;
  /** These people only; unset = everyone. */
  userIds?: readonly string[];
  batchSize?: number;
  limit?: number;
  /** The id this move gets; unset = a new one. */
  asRun?: string;
  /** The run is a step of an upgrade (move-chats-on-upgrade.ts). Not on the command line. */
  upgrading?: boolean;
  /** Seam for tests: runs inside a chat's transaction, after its writes and before they are checked. */
  beforeCheck?: (tx: Tx, conversationId: string) => Promise<void>;
}

export interface Totals { chats: number; messages: number }

export interface RunSummary {
  dryRun: boolean;
  runId: string;
  /** Chats moved or put back; on a dry run, those that would be. */
  done: number;
  /** Messages in those chats, counted inside each one's transaction. */
  messages: number;
  skipped: Record<SkipReason, number>;
  /** People who were given a Home drive or Imago page first; on a dry run, those who would be. */
  provisioned: number;
  /** Moved chats for which something written after their move was put right. */
  settled: number;
  /** Revert only: chats that are not on their owner's Imago page now, left as they are. */
  elsewhere: number;
  /** Revert only: chats of the run that are still on the page, but for those elsewhere. */
  notPutBack: number;
  failed: number;
  /** Which chats and people those were. */
  failures: string[];
  /** All chats, of every kind, and all messages of the people asked about, at the start and at the end. */
  before: Totals;
  after: Totals;
  /** There are fewer of either at the end. A move removes none, so something else did, or something is wrong. */
  fewer: boolean;
  /** The slowest fingerprint of a chat, and the largest chats. A move takes two while the owner's row is locked. */
  slowestMs: number;
  mostMessages: number;
  mostBytes: number;
  /** Why the run ended early, if it did. */
  stopped: string | null;
  /** Chats without a page that are left afterwards, for the people asked about. */
  left: number;
  /** Their other chats that still have a summary of the old kind afterwards; on a dry run, how many there are. */
  oldSummaries: number;
}

const emptySummary = (dryRun: boolean, runId: string, before: Totals = { chats: 0, messages: 0 }): RunSummary => ({
  dryRun, runId, done: 0, messages: 0, skipped: { replying: 0, recent: 0, wakeup_firing: 0, locked: 0 },
  provisioned: 0, settled: 0, elsewhere: 0, notPutBack: 0, failed: 0, failures: [], before, after: before, fewer: false, slowestMs: 0, mostMessages: 0, mostBytes: 0, stopped: null, left: 0, oldSummaries: 0,
});

/** The person's Imago page, when it is alive and in their Home drive. */
async function liveImagoPage(reader: Reader | MigrationDb, userId: string): Promise<{ id: string; hasReach: boolean } | null> {
  const [page] = await reader
    .select({ id: pages.id, hasReach: pages.userScopedAccess })
    .from(userBuiltinAgents)
    .innerJoin(pages, and(eq(pages.id, userBuiltinAgents.pageId), eq(pages.isTrashed, false)))
    .innerJoin(drives, and(eq(drives.id, pages.driveId), eq(drives.kind, 'HOME'), eq(drives.ownerId, userId)))
    .where(and(eq(userBuiltinAgents.userId, userId), eq(userBuiltinAgents.key, 'imago')))
    .limit(1);
  return page ?? null;
}

/** Why a chat must be left for the next run, or null. */
async function whyInUse(reader: Reader | MigrationDb, conversationId: string, rules = BY_HAND): Promise<SkipReason | null> {
  const minutesAgo = (minutes: number) => sql`${utcNow} - make_interval(mins => ${minutes}::int)`;
  const { rows } = await reader.execute<{ replying: boolean; recent: boolean; firing: boolean }>(sql`
    SELECT
      EXISTS (SELECT 1 FROM ai_stream_sessions s WHERE s.conversation_id = ${conversationId} AND s.status = 'streaming' AND (
        GREATEST(s.started_at, s.last_heartbeat_at) > ${minutesAgo(rules.silent)}
        OR (s.last_heartbeat_at >= s.started_at + make_interval(mins => ${HEARTBEAT_CAP_MINUTES}::int) AND s.started_at > ${minutesAgo(STREAM_GONE_MINUTES)})))
      OR EXISTS (SELECT 1 FROM messages m WHERE m."conversationId" = ${conversationId} AND m.status = 'streaming'
        AND m."createdAt" > ${minutesAgo(rules.silent)}) AS replying,
      EXISTS (
        SELECT 1 FROM (
          SELECT c."updatedAt" AS at FROM conversations c WHERE c.id = ${conversationId}
          UNION ALL SELECT c."lastMessageAt" FROM conversations c WHERE c.id = ${conversationId}
          UNION ALL SELECT max(m."createdAt") FROM messages m WHERE m."conversationId" = ${conversationId}
        ) changes
        -- A date far ahead is a wrong clock, and must not hold a chat back for ever.
        WHERE changes.at BETWEEN ${minutesAgo(rules.quiet)} AND ${utcNow} + make_interval(mins => ${rules.quiet}::int)
      ) AS recent,
      EXISTS (SELECT 1 FROM agent_wakeups w WHERE w."conversationId" = ${conversationId} AND w.status = 'firing'
        ${rules.firing === null ? sql`` : sql`AND w."claimedAt" > ${minutesAgo(rules.firing)}`}) AS firing`);
  const [state] = rows;
  if (state.replying) return 'replying';
  if (state.recent) return 'recent';
  return state.firing ? 'wakeup_firing' : null;
}

interface Fingerprint { messages: number; bytes: number; ms: number; content: string; settings: string }

/** Every column of every message, and every column of the chat but those a move sets. */
async function fingerprintOf(reader: Reader, conversationId: string): Promise<Fingerprint> {
  const started = performance.now();
  const { rows } = await reader.execute<Omit<Fingerprint, 'ms'>>(sql`
    SELECT all_messages.*, md5((to_jsonb(c) - ARRAY['type', 'contextId', 'isShared', 'chosenWalletId', 'rev'])::text) AS settings
    FROM conversations c, LATERAL (
      SELECT count(*)::int AS messages, coalesce(sum(octet_length(row)), 0)::float8 AS bytes,
        md5(coalesce(string_agg(md5(row), '' ORDER BY id), '')) AS content
      FROM (SELECT m.id, m::text AS row FROM messages m WHERE m."conversationId" = c.id OFFSET 0) each_message
    ) all_messages
    WHERE c.id = ${conversationId}`);
  if (!rows[0]) throw new ChatChangedError('the chat is gone');
  return { ...rows[0], ms: performance.now() - started };
}

/** Throws, and so takes the chat's transaction back, unless the chat has all it had. */
async function checkUnchanged(tx: Tx, conversationId: string, before: Fingerprint): Promise<void> {
  const after = await fingerprintOf(tx, conversationId);
  if (after.messages !== before.messages || after.content !== before.content || after.settings !== before.settings) {
    throw new ChatChangedError('its messages or settings differ after the write');
  }
}

/**
 * The locks for one chat, in the order provisioning takes them: the person, then the chat. A turn takes them the other
 * way round, so nothing is waited for once the person's row is held: what is busy makes the chat 'locked', for the next
 * run. The advisory lock is the one a turn holds while it starts. A turn that finds it busy goes on without it, so it is
 * held for one short transaction and `whyInUse` decides as well. Returns the chat, or null when it is gone, or 'locked'.
 */
async function lockChat(tx: Tx, userId: string, conversationId: string) {
  await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${PERSON_TIMEOUT}'`));
  await lockImagoUser(tx, userId);
  await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${HELD_TIMEOUT}'`));
  const { rows } = await tx.execute<{ free: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtext(${`ai-send:${conversationId}`})) AS free`);
  if (!rows[0].free) return 'locked' as const;
  const [chat] = await tx.select().from(conversations).where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId))).for('update', noWait);
  return chat ?? null;
}

/** The chat's timed wakeups and watches that are still to come, locked so that the cron, which passes over locked rows, claims none halfway. */
const lockPendingWakeups = (tx: Tx, conversationId: string, page: SQL) => tx
  .select({ id: agentWakeups.id })
  .from(agentWakeups)
  // 'firing' too: `whyInUse` then sees it, and a row that was claimed a moment ago is not taken for a pending one.
  .where(and(eq(agentWakeups.conversationId, conversationId), inArray(agentWakeups.status, ['pending', 'firing']), page))
  .orderBy(agentWakeups.id)
  .for('update', noWait);

/** Only the agent page: a watch's drive is the drive it watches, and a chat without a page gave the others none. */
async function pointWakeups(tx: Tx, ids: string[], agentPageId: string | null): Promise<void> {
  if (ids.length === 0) return;
  await tx.update(agentWakeups).set({ agentPageId, updatedAt: sql`${agentWakeups.updatedAt}` }).where(inArray(agentWakeups.id, ids));
}

/** Messages held for the night. Finished ones are history and stay as they are. */
async function pointHeldDeliveries(tx: Tx, conversationId: string, page: SQL, agentPageId: string | null): Promise<string[]> {
  const rows = await tx
    .select({ id: agentMessageDeliveries.id })
    .from(agentMessageDeliveries)
    .where(and(eq(agentMessageDeliveries.conversationId, conversationId), eq(agentMessageDeliveries.outcome, 'held'), page))
    .orderBy(agentMessageDeliveries.id)
    .for('update', noWait);
  const ids = rows.map((row) => row.id);
  if (ids.length > 0) await tx.update(agentMessageDeliveries).set({ agentPageId }).where(inArray(agentMessageDeliveries.id, ids));
  return ids;
}

const lockSummaries = (tx: Tx, conversationId: string) => tx
  .select({ source: conversationCompactions.source, version: conversationCompactions.summaryVersion })
  .from(conversationCompactions)
  .where(eq(conversationCompactions.conversationId, conversationId))
  .orderBy(conversationCompactions.source)
  .for('update', noWait);

const dropSummaries = (tx: Tx, conversationId: string, source?: 'page' | 'global') => tx
  .delete(conversationCompactions)
  .where(and(eq(conversationCompactions.conversationId, conversationId), source && eq(conversationCompactions.source, source)));

/**
 * The summary the chat used becomes the page's. One stored for a page is dropped: while the chat had none, nothing
 * read it, and it may quote what was removed since. The version goes above both, so a summary still being written for
 * either finds its row gone or its version passed, and is not stored.
 */
async function convertSummary(tx: Tx, conversationId: string, pageId: string): Promise<PreviousSummaryState> {
  const stored = await lockSummaries(tx, conversationId);
  const has = (source: string) => stored.some((row) => row.source === source);
  if (has('page')) await dropSummaries(tx, conversationId, 'page');
  if (has('global')) {
    await tx
      .update(conversationCompactions)
      .set({ source: 'page', pageId, summaryVersion: Math.max(...stored.map((row) => row.version)) + 1, updatedAt: sql`${conversationCompactions.updatedAt}` })
      .where(and(eq(conversationCompactions.conversationId, conversationId), eq(conversationCompactions.source, 'global')));
  }
  if (has('global')) return has('page') ? 'both' : 'global';
  return has('page') ? 'page' : 'none';
}

async function isPersonalWallet(tx: Tx, userId: string, walletId: string | null): Promise<boolean> {
  if (walletId === null) return false;
  const rows = await tx.select({ id: wallets.id }).from(wallets).where(and(eq(wallets.id, walletId), personalRootWalletOf(userId)));
  return rows.length > 0;
}

type Outcome =
  | { kind: 'done'; size?: Fingerprint }
  | { kind: 'skip'; reason: SkipReason }
  /** No longer what this run is for: another run, or its owner, was first. */
  | { kind: 'nothing' }
  | { kind: 'elsewhere' };

async function moveChat(tx: Tx, userId: string, conversationId: string, runId: string, rules: InUseRules, beforeCheck: MoveOptions['beforeCheck']): Promise<Outcome> {
  // Asked first without a lock, so that a chat in use is not touched at all; asked again once it is locked.
  const busy = await whyInUse(tx, conversationId, rules);
  if (busy) return { kind: 'skip', reason: busy };
  const chat = await lockChat(tx, userId, conversationId);
  if (chat === 'locked') return { kind: 'skip', reason: 'locked' };
  if (chat?.type !== 'global') return { kind: 'nothing' };
  const wakeups = await lockPendingWakeups(tx, conversationId, isNull(agentWakeups.agentPageId));
  const reason = await whyInUse(tx, conversationId, rules);
  if (reason) return { kind: 'skip', reason };
  const page = await liveImagoPage(tx, userId);
  if (!page) throw new Error('the Imago page went away');

  const before = await fingerprintOf(tx, conversationId);
  const wakeupIds = wakeups.map((row) => row.id);
  await pointWakeups(tx, wakeupIds, page.id);
  const deliveryIds = await pointHeldDeliveries(tx, conversationId, isNull(agentMessageDeliveries.agentPageId), page.id);
  const previousSummary = await convertSummary(tx, conversationId, page.id);
  // Page turns are paid from Home, where only the person's own wallet means the same as before.
  const keepsWallet = await isPersonalWallet(tx, userId, chat.chosenWalletId);
  await tx
    .update(conversations)
    .set({
      type: 'page', contextId: page.id, isShared: false, chosenWalletId: keepsWallet ? chat.chosenWalletId : null,
      rev: sql`${conversations.rev} + 1`,
      // Named, or the column's own default would put every old chat at the top of the list.
      updatedAt: sql`${conversations.updatedAt}`,
    })
    .where(eq(conversations.id, conversationId));
  await tx.insert(conversationMoves).values({
    conversationId, userId, targetPageId: page.id, runId, previousSummary, wakeupIds, deliveryIds,
    previousContextId: chat.contextId, previousIsShared: chat.isShared, previousChosenWalletId: chat.chosenWalletId,
    // After the chat was locked, so that a message written while this waited for the person is not new.
    movedAt: utcNow,
  });
  await beforeCheck?.(tx, conversationId);
  await checkUnchanged(tx, conversationId, before);
  return { kind: 'done', size: before };
}

async function revertChat(tx: Tx, userId: string, conversationId: string, runId: string, beforeCheck: MoveOptions['beforeCheck']): Promise<Outcome> {
  // Asked first without a lock, so that a chat in use is not touched at all; asked again once it is locked.
  const busy = await whyInUse(tx, conversationId);
  if (busy) return { kind: 'skip', reason: busy };
  const chat = await lockChat(tx, userId, conversationId);
  if (chat === 'locked') return { kind: 'skip', reason: 'locked' };
  const [move] = await tx.select().from(conversationMoves).where(and(eq(conversationMoves.conversationId, conversationId), eq(conversationMoves.runId, runId)));
  if (!chat || !move) return { kind: 'nothing' };
  // Provisioning may have carried it to a newer page than the one it was moved to.
  const page = await liveImagoPage(tx, userId);
  if (chat.type !== 'page' || !page || chat.contextId !== page.id) return { kind: 'elsewhere' };
  // Not only the recorded ones: the person may have made new ones since.
  const wakeups = await lockPendingWakeups(tx, conversationId, eq(agentWakeups.agentPageId, page.id));
  const reason = await whyInUse(tx, conversationId);
  if (reason) return { kind: 'skip', reason };

  const before = await fingerprintOf(tx, conversationId);
  await pointWakeups(tx, wakeups.map((row) => row.id), null);
  await pointHeldDeliveries(tx, conversationId, eq(agentMessageDeliveries.agentPageId, page.id), null);
  // No summary comes back into use: messages may have been edited or undone on the page. An empty one takes the place,
  // so that one still being written is not stored.
  const stored = await lockSummaries(tx, conversationId);
  await dropSummaries(tx, conversationId);
  await tx.insert(conversationCompactions).values({
    conversationId, source: 'global', summarizerModel: 'invalidated', summaryVersion: Math.max(0, ...stored.map((row) => row.version)) + 1,
  });
  // A wallet chosen since the move stays.
  const left = (await isPersonalWallet(tx, userId, move.previousChosenWalletId)) ? move.previousChosenWalletId : null;
  await tx
    .update(conversations)
    .set({
      // The database allows a chat of this kind no context, so an old row that had one does not get it back.
      type: 'global', contextId: null, isShared: move.previousIsShared,
      chosenWalletId: chat.chosenWalletId === left ? move.previousChosenWalletId : chat.chosenWalletId,
      rev: sql`${conversations.rev} + 1`,
      updatedAt: sql`${conversations.updatedAt}`,
    })
    .where(eq(conversations.id, conversationId));
  await tx.delete(conversationMoves).where(eq(conversationMoves.conversationId, conversationId));
  await beforeCheck?.(tx, conversationId);
  await checkUnchanged(tx, conversationId, before);
  return { kind: 'done', size: before };
}

/** Runs one chat's transaction and books how it ended. Returns false when the run must stop. */
async function runChat(summary: RunSummary, conversationId: string, work: () => Promise<Outcome>): Promise<boolean> {
  let outcome: Outcome;
  try {
    outcome = await retryOnDeadlock(work, 2);
  } catch (error) {
    const code = pgErrorCode(error);
    if (code === LOCK_NOT_AVAILABLE || code === DEADLOCK_DETECTED) {
      outcome = { kind: 'skip', reason: 'locked' };
    } else {
      summary.failed++;
      summary.failures.push(`chat ${conversationId}`);
      const what = error instanceof ChatChangedError ? `it would have changed: ${error.message}` : describeError(error);
      console.error(`  chat ${conversationId}: FAILED, nothing of it was stored — ${what}`);
      if (error instanceof ChatChangedError) summary.stopped = `chat ${conversationId} would have changed`;
      else if (isDatabaseProblem(error)) summary.stopped = 'the database could not be used';
      return summary.stopped === null;
    }
  }
  if (outcome.kind === 'done') {
    summary.done++;
    const { messages, bytes, ms } = outcome.size ?? { messages: 0, bytes: 0, ms: 0 };
    summary.messages += messages;
    summary.slowestMs = Math.max(summary.slowestMs, ms);
    summary.mostMessages = Math.max(summary.mostMessages, messages);
    summary.mostBytes = Math.max(summary.mostBytes, bytes);
  } else if (outcome.kind === 'skip') {
    summary.skipped[outcome.reason]++;
    console.log(`  chat ${conversationId}: skipped (${outcome.reason})`);
  } else if (outcome.kind === 'elsewhere') {
    summary.elsewhere++;
    console.log(`  chat ${conversationId}: not on its owner's Imago page now, left as it is`);
  }
  return true;
}

/** The people `rows` names, a page at a time by id. */
async function* peopleOf(userIds: readonly string[] | undefined, batchSize: number, next: (cursor: string) => Promise<{ userId: string }[]>): AsyncGenerator<string> {
  if (userIds) {
    yield* [...new Set(userIds)];
    return;
  }
  for (let cursor = ''; ;) {
    const batch = await next(cursor);
    for (const { userId } of batch) yield userId;
    if (batch.length < batchSize) return;
    cursor = batch[batch.length - 1].userId;
  }
}

const isGlobal = eq(conversations.type, 'global');
/** Ends a WHERE on `conversations c`: the people asked about, or everyone. */
const ofPeople = (userIds: readonly string[] | undefined) => userIds
  ? sql` AND c."userId" IN (${sql.join(userIds.map((id) => sql`${id}`), sql`, `)})`
  : sql``;

async function countLeft(userIds: readonly string[] | undefined): Promise<number> {
  const [row] = await getMigrationDb()
    .select({ n: sql<number>`count(*)::int` }).from(conversations)
    .where(and(isGlobal, userIds && inArray(conversations.userId, [...userIds])));
  return row.n;
}

/** Nothing reads such a summary: a chat on a page or in a drive has one of its own. */
const withOldSummary = sql`FROM conversations c WHERE c.type <> 'global'
  AND EXISTS (SELECT 1 FROM conversation_compactions s WHERE s.conversation_id = c.id AND s.source = 'global')`;

async function countOldSummaries(userIds: readonly string[] | undefined): Promise<number> {
  const { rows: [row] } = await getMigrationDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n ${withOldSummary}${ofPeople(userIds)}`);
  return row.n;
}

/** All chats and messages of the people asked about, whatever kind they are. */
async function countTotals(userIds: readonly string[] | undefined): Promise<Totals> {
  const theirs = userIds && inArray(conversations.userId, [...userIds]);
  const { rows: [row] } = await getMigrationDb().execute<{ chats: number; messages: number }>(theirs
    ? sql`SELECT (SELECT count(*)::int FROM ${conversations} WHERE ${theirs}) AS chats,
        (SELECT count(*)::int FROM messages m WHERE m."conversationId" IN (SELECT ${conversations.id} FROM ${conversations} WHERE ${theirs})) AS messages`
    : sql`SELECT (SELECT count(*)::int FROM conversations) AS chats, (SELECT count(*)::int FROM messages) AS messages`);
  return row;
}

/** The end of a run: what is left, and whether all that was there still is. */
async function finish(summary: RunSummary, userIds: readonly string[] | undefined, verb: 'moved' | 'put back'): Promise<RunSummary> {
  summary.left = await countLeft(userIds);
  summary.oldSummaries = await countOldSummaries(userIds);
  summary.after = await countTotals(userIds);
  summary.fewer = summary.after.chats < summary.before.chats || summary.after.messages < summary.before.messages;
  printSummary(summary, verb);
  return summary;
}

/**
 * Why no new Imago page may be made for the person now, or null: their chats on the page it replaces come along, and
 * that write waits for a chat while it holds the person's row, as at every sign-in.
 */
async function whyKeepPage(db: MigrationDb, userId: string, rules: InUseRules): Promise<SkipReason | null> {
  const chats = await db.select({ id: conversations.id }).from(conversations)
    .innerJoin(userBuiltinAgents, and(eq(userBuiltinAgents.userId, userId), eq(userBuiltinAgents.key, 'imago'), eq(userBuiltinAgents.pageId, conversations.contextId)))
    .where(and(eq(conversations.userId, userId), eq(conversations.type, 'page')));
  for (const { id } of chats) {
    const reason = await whyInUse(db, id, rules);
    if (reason) return reason;
  }
  return null;
}

/** A missing Home drive or Imago page, made by the functions sign-in uses. Returns whether there was anything to make, or why it must wait. */
async function provisionIfNeeded(db: MigrationDb, userId: string, dryRun: boolean, rules: InUseRules): Promise<boolean | SkipReason> {
  const page = await liveImagoPage(db, userId);
  if (page?.hasReach) return false;
  const reason = page ? null : await whyKeepPage(db, userId, rules);
  if (reason) return reason;
  if (dryRun) return true;
  await provisionHomeDriveIfNeeded(userId);
  // The step above only logs an agent that could not be made; this one throws.
  await provisionImagoAgents(userId, db);
  if (!(await liveImagoPage(db, userId))) throw new Error('the Imago page is not in Home');
  return true;
}

/** `messages` stays on no list here: it is never written. `imagoPageId` is null for a chat that is not on that page. */
const lateWrites = sql`
  SELECT c.id, c."userId", a."pageId" AS "imagoPageId" FROM conversations c
  LEFT JOIN user_builtin_agents a ON a."userId" = c."userId" AND a.key = 'imago' AND a."pageId" = c."contextId" AND c.type = 'page'
  WHERE c.type <> 'global' AND (
    EXISTS (SELECT 1 FROM conversation_compactions s WHERE s.conversation_id = c.id AND s.source = 'global')
    OR (a."pageId" IS NOT NULL AND (
      EXISTS (SELECT 1 FROM agent_wakeups w WHERE w."conversationId" = c.id AND w.status = 'pending' AND w."agentPageId" IS NULL)
      OR EXISTS (SELECT 1 FROM agent_message_deliveries d WHERE d."conversationId" = c.id AND d.outcome = 'held' AND d."agentPageId" IS NULL)
    ))
  )`;

/**
 * What a server that read a chat before its move wrote after it: a wakeup or held message without the agent page, or a
 * summary of the old kind. On the Imago page the first two get that page. The summary is removed wherever the chat is,
 * since nothing reads it and the database will refuse it one day.
 */
async function settleLateWrites(db: MigrationDb, summary: RunSummary, userIds: readonly string[] | undefined): Promise<void> {
  const { rows } = await db.execute<{ id: string; userId: string; imagoPageId: string | null }>(sql`${lateWrites}${ofPeople(userIds)} ORDER BY c.id`);
  for (const { id, userId, imagoPageId } of rows) {
    if (summary.dryRun) {
      summary.settled++;
      continue;
    }
    const counted = emptySummary(false, summary.runId);
    const goOn = await runChat(counted, id, () => db.transaction(async (tx): Promise<Outcome> => {
      const chat = await lockChat(tx, userId, id);
      if (chat === 'locked') return { kind: 'skip', reason: 'locked' };
      // On no page (put back meanwhile), its summary is the one it uses.
      if (!chat || chat.type === 'global') return { kind: 'nothing' };
      await dropSummaries(tx, id, 'global');
      if (imagoPageId === null || chat.contextId !== imagoPageId) return { kind: 'done' };
      const wakeupIds = (await lockPendingWakeups(tx, id, isNull(agentWakeups.agentPageId))).map((row) => row.id);
      await pointWakeups(tx, wakeupIds, imagoPageId);
      const deliveryIds = await pointHeldDeliveries(tx, id, isNull(agentMessageDeliveries.agentPageId), imagoPageId);
      const added = (column: SQL, ids: string[]) => sql`${column} || ARRAY[${sql.join(ids.map((each) => sql`${each}`), sql`, `)}]::text[]`;
      await tx.update(conversationMoves).set({
        wakeupIds: added(sql`${conversationMoves.wakeupIds}`, wakeupIds),
        deliveryIds: added(sql`${conversationMoves.deliveryIds}`, deliveryIds),
      }).where(eq(conversationMoves.conversationId, id));
      return { kind: 'done' };
    }));
    summary.settled += counted.done;
    summary.failed += counted.failed;
    summary.failures.push(...counted.failures);
    summary.skipped.locked += counted.skipped.locked;
    summary.stopped = counted.stopped;
    if (!goOn) return;
  }
}

/** Whether a run would find a chat to move, or something to put right for one that was moved. */
export async function hasWork(): Promise<boolean> {
  const { rows: [row] } = await getMigrationDb().execute<{ work: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM conversations WHERE type = 'global') OR EXISTS (${lateWrites}) AS work`);
  return row.work;
}

export async function runMove({ dryRun = false, userIds, batchSize = DEFAULT_BATCH_SIZE, limit, asRun = createId(), upgrading = false, beforeCheck }: MoveOptions): Promise<RunSummary> {
  const rules = upgrading ? UPGRADING : BY_HAND;
  // Provisioning without it records people as unknown in the activity log, which cannot be corrected.
  if (!dryRun && (process.env.ENCRYPTION_KEY ?? '').length < MIN_ENCRYPTION_KEY_LENGTH) throw new UsageError('ENCRYPTION_KEY is missing or too short. Nothing was changed.');
  const db = getMigrationDb();
  const summary = emptySummary(dryRun, asRun, await countTotals(userIds));
  console.log(`${dryRun ? '[DRY RUN] ' : ''}Moving chats, run ${summary.runId}\n`);

  await settleLateWrites(db, summary, userIds);
  const people = peopleOf(userIds, batchSize, (cursor) => db
    .selectDistinct({ userId: conversations.userId }).from(conversations)
    .where(and(isGlobal, gt(conversations.userId, cursor))).orderBy(asc(conversations.userId)).limit(batchSize));
  const isFull = () => limit !== undefined && summary.done >= limit;

  for await (const userId of people) {
    if (summary.stopped || isFull()) break;
    const chats = await db.select({ id: conversations.id }).from(conversations)
      .where(and(eq(conversations.userId, userId), isGlobal)).orderBy(asc(conversations.id));
    if (chats.length === 0) {
      console.log(`  user ${userId}: no chat to move`);
      continue;
    }
    try {
      const provisioned = await provisionIfNeeded(db, userId, dryRun, rules);
      if (typeof provisioned === 'string') {
        summary.skipped[provisioned] += chats.length;
        console.log(`  user ${userId}: needs a new Imago page, and a chat on the old one is in use (${provisioned}); ${chats.length} chat(s) skipped`);
        continue;
      }
      if (provisioned) summary.provisioned++;
    } catch (error) {
      summary.failed++;
      summary.failures.push(`user ${userId}`);
      console.error(`  user ${userId}: FAILED, none of ${chats.length} chat(s) was moved — ${describeError(error)}`);
      if (isDatabaseProblem(error)) summary.stopped = 'the database could not be used';
      continue;
    }
    const doneBefore = summary.done;
    for (const { id } of chats) {
      if (isFull()) break;
      const goOn = await runChat(summary, id, () => dryRun
        ? withReadOnly((tx) => inspectChat(tx, id, 'global', rules))
        : db.transaction((tx) => moveChat(tx, userId, id, summary.runId, rules, beforeCheck)));
      if (!goOn) break;
    }
    console.log(`  user ${userId}: ${summary.done - doneBefore} of ${chats.length} chat(s)`);
  }

  return finish(summary, userIds, 'moved');
}

/** The dry run's look at one chat: the same reasons to skip it, without a lock. */
async function inspectChat(tx: ReadOnlyTx, conversationId: string, type: 'global' | 'page', rules = BY_HAND): Promise<Outcome> {
  const [chat] = await tx.select({ type: conversations.type }).from(conversations).where(eq(conversations.id, conversationId));
  if (chat?.type !== type) return { kind: type === 'page' && chat ? 'elsewhere' : 'nothing' };
  const reason = await whyInUse(tx, conversationId, rules);
  if (reason) return { kind: 'skip', reason };
  return { kind: 'done', size: await fingerprintOf(tx, conversationId) };
}

export async function runRevert({ dryRun = false, userIds, limit, runId, beforeCheck }: MoveOptions & { runId: string }): Promise<RunSummary> {
  const db = getMigrationDb();
  console.log(`${dryRun ? '[DRY RUN] ' : ''}Putting back the chats of run ${runId}\n`);
  const moves = await db
    .select({ id: conversationMoves.conversationId, userId: conversationMoves.userId }).from(conversationMoves)
    .where(and(eq(conversationMoves.runId, runId), userIds && inArray(conversationMoves.userId, [...userIds])))
    .orderBy(asc(conversationMoves.userId), asc(conversationMoves.conversationId));
  if (moves.length === 0) throw new UsageError(`No moved chat is recorded for run ${runId}${userIds ? ' and these people' : ''}. Nothing was changed.`);
  const summary = emptySummary(dryRun, runId, await countTotals(userIds));
  for (const { id, userId } of moves) {
    if (limit !== undefined && summary.done >= limit) break;
    const goOn = await runChat(summary, id, () => dryRun
      ? withReadOnly((tx) => inspectChat(tx, id, 'page'))
      : db.transaction((tx) => revertChat(tx, userId, id, runId, beforeCheck)));
    if (!goOn) break;
  }
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(conversationMoves)
    .where(and(eq(conversationMoves.runId, runId), userIds && inArray(conversationMoves.userId, [...userIds])));
  summary.notPutBack = Math.max(0, n - summary.elsewhere);
  return finish(summary, userIds, 'put back');
}

/** Ids printed in one line. */
const SHOWN_IDS = 20;
const shown = (ids: readonly string[]) => `${ids.slice(0, SHOWN_IDS).join(', ')}${ids.length > SHOWN_IDS ? ', …' : ''}`;

/** Few lines, at the very end: a log that is read later may hold only the last ones. */
function printSummary(summary: RunSummary, verb: string): void {
  const { dryRun, runId, done, messages, skipped, provisioned, settled, elsewhere, failed, failures, before, after, fewer, slowestMs, mostMessages, mostBytes, stopped, left, oldSummaries, notPutBack } = summary;
  const inUse = SKIP_REASONS.reduce((sum, reason) => sum + skipped[reason], 0);
  console.log([
    `\n${stopped ? `STOPPED: ${stopped}` : 'Done'}${dryRun ? ' (dry run, nothing written)' : ''}. Run ${runId}`,
    `  chats ${dryRun ? 'that would be ' : ''}${verb}: ${done}, with ${messages} message(s); chats without a page left: ${left}`,
    `  other chats with a summary of the old kind ${dryRun ? 'now' : 'left'}: ${oldSummaries}`,
    `  skipped, in use: ${inUse} (${SKIP_REASONS.map((reason) => `${reason} ${skipped[reason]}`).join(', ')}); ${verb === 'moved'
      ? `people given a Home drive or Imago page: ${provisioned}; moved earlier, late writes put right: ${settled}`
      : `not on the Imago page now, left as they are: ${elsewhere}; of this run still to put back: ${notPutBack}`}`,
    `  failed: ${failed}${failures.length > 0 ? ` — ${shown(failures)}` : ''}`,
    `  of every kind: ${before.chats} chat(s) and ${before.messages} message(s) before, ${after.chats} and ${after.messages} after${
      fewer ? ' — FEWER than before: find out why before going on. A person or a cron may have removed them.' : ''}`,
    `  slowest chat: ${Math.round(2 * slowestMs)} ms for its two fingerprints; largest chat: ${mostMessages} message(s), and ${Math.ceil(mostBytes / 1024)} KB`,
  ].join('\n'));
}

/**
 * How a command ended, as the only line of the output that may go into a public log: no number and no id but the run's.
 * scripts/fly-migration-diagnostics.sh lets exactly these through.
 */
export function publicResult(mode: string, summary: RunSummary): string {
  const { dryRun, stopped, failed, fewer, left, oldSummaries, notPutBack } = summary;
  const unfinished = (mode === 'move' ? left + oldSummaries : notPutBack) > 0;
  const word = stopped ? 'stopped' : failed > 0 || fewer ? 'failed' : unfinished && !dryRun ? 'some left, run again' : 'done';
  return `MOVE-CHATS ${dryRun ? 'dry-run' : mode} ${summary.runId}: ${word}`;
}

export interface VerifyReport {
  moved: number;
  /** The runs that moved them, the oldest first, with how many. */
  runs: { id: string; chats: number }[];
  /** What must be empty, as ids by what is wrong with them. */
  problems: Record<string, string[]>;
  /** Moved chats their owners have deleted, before the move or since. They stay deleted. */
  deleted: number;
  /** Moved chats their owners have shared since. Their right, so only counted. */
  sharedSince: number;
}

const PROBLEMS: Record<string, SQL> = {
  'chats without a page left': sql`SELECT id FROM conversations WHERE type = 'global'`,
  'moved chats not on their owner\'s live Imago page in Home': sql`
    SELECT mv."conversationId" AS id FROM conversation_moves mv JOIN conversations c ON c.id = mv."conversationId"
    WHERE c.type <> 'page' OR c."userId" <> mv."userId" OR NOT EXISTS (
      SELECT 1 FROM user_builtin_agents a JOIN pages p ON p.id = a."pageId" AND NOT p."isTrashed"
      JOIN drives d ON d.id = p."driveId" AND d.kind = 'HOME' AND d."ownerId" = a."userId"
      WHERE a."userId" = c."userId" AND a.key = 'imago' AND a."pageId" = c."contextId")`,
  'moved chats with a wallet Home cannot use': sql`
    SELECT mv."conversationId" AS id FROM conversation_moves mv
    JOIN conversations c ON c.id = mv."conversationId" LEFT JOIN pages p ON p.id = c."contextId"
    WHERE c."chosenWalletId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM wallets w WHERE w.id = c."chosenWalletId" AND (
        (w."userId" = c."userId" AND w."ownerType" = 'user' AND w."subjectType" IS NULL AND w."parentWalletId" IS NULL)
        OR (w."subjectType" = 'drive' AND w."subjectId" = p."driveId")))`,
  'other chats with a summary of the old kind': sql`SELECT c.id ${withOldSummary}`,
  'pending wakeups and watches without an agent page': sql`SELECT id FROM agent_wakeups WHERE status IN ('pending', 'firing') AND "agentPageId" IS NULL`,
  'held messages without an agent page': sql`SELECT id FROM agent_message_deliveries WHERE outcome = 'held' AND "agentPageId" IS NULL`,
};

export async function runVerify(): Promise<VerifyReport> {
  const report = await withReadOnly(async (tx): Promise<VerifyReport> => {
    const problems: Record<string, string[]> = {};
    for (const [name, query] of Object.entries(PROBLEMS)) {
      const { rows } = await tx.execute<{ id: string }>(sql`${query} ORDER BY 1`);
      if (rows.length > 0) problems[name] = rows.map((row) => row.id);
    }
    const { rows: [counts] } = await tx.execute<{ moved: number; deleted: number; shared: number }>(sql`
      SELECT count(*)::int AS moved, (count(*) FILTER (WHERE NOT c."isActive"))::int AS deleted, (count(*) FILTER (WHERE c."isShared"))::int AS shared
      FROM conversation_moves mv JOIN conversations c ON c.id = mv."conversationId"`);
    const { rows: runs } = await tx.execute<{ id: string; chats: number }>(sql`
      SELECT "runId" AS id, count(*)::int AS chats FROM conversation_moves GROUP BY 1 ORDER BY min("movedAt"), 1`);
    return { moved: counts.moved, runs, problems, deleted: counts.deleted, sharedSince: counts.shared };
  });
  const found = Object.entries(report.problems);
  console.log([
    `Moved chats: ${report.moved} (deleted by their owner: ${report.deleted}, shared by their owner since: ${report.sharedSince})`,
    ...report.runs.map(({ id, chats }) => `  run ${id}: ${chats} chat(s)`),
    ...found.map(([name, ids]) => `  PROBLEM: ${name}: ${ids.length} — ${shown(ids)}`),
    found.length === 0 ? 'Verified: nothing is left and nothing is wrong.' : 'Not finished.',
  ].join('\n'));
  return report;
}

/** Something about how the script was called; its message holds nothing from the database but ids the caller gave. */
export class UsageError extends Error {}

export type Command =
  | { mode: 'help' }
  | { mode: 'verify' }
  | { mode: 'move'; options: MoveOptions }
  | { mode: 'revert'; options: MoveOptions & { runId: string } };

export function parseArgs(argv: readonly string[]): Command {
  const rest: string[] = [];
  const userIds: string[] = [];
  const set = new Set<string>();
  let runId: string | undefined;
  let asRun: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split('=', 2);
    const value = () => {
      const raw = inline ?? argv[++i];
      if (!raw || raw.startsWith('--')) throw new UsageError(`${flag} needs an id`);
      return raw;
    };
    if (flag === '--user') userIds.push(value());
    else if (flag === '--run') runId = value();
    else if (flag === '--as-run') asRun = value();
    else if (['--all', '--verify', '--revert', '--help'].includes(argv[i])) set.add(argv[i]);
    else rest.push(argv[i]);
  }
  let common: ReturnType<typeof parseBackfillArgs>;
  try {
    common = parseBackfillArgs(rest, DEFAULT_BATCH_SIZE);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : 'Unknown argument');
  }
  if (set.has('--help')) return { mode: 'help' };
  const all = set.has('--all');
  if (set.has('--verify')) {
    if (argv.length > 1) throw new UsageError('--verify always looks at everything and takes no other option');
    return { mode: 'verify' };
  }
  if (all && userIds.length > 0) throw new UsageError('Use --all or --user, not both');
  if (asRun !== undefined && (set.has('--revert') || !/^[a-z0-9]{20,32}$/.test(asRun))) throw new UsageError('--as-run goes with a move, and takes 20 to 32 small letters and digits');
  const options: MoveOptions = { ...common, ...(userIds.length > 0 && { userIds }), ...(asRun !== undefined && { asRun }) };
  if (set.has('--revert')) {
    if (runId === undefined) throw new UsageError('--revert needs --run <id>');
    if (all) throw new UsageError('--revert puts back one run; --all does not go with it');
    return { mode: 'revert', options: { ...options, runId } };
  }
  if (runId !== undefined) throw new UsageError('--run goes with --revert');
  if (!all && userIds.length === 0) throw new UsageError('Say whose chats: --user <id>, or --all once a person has read the output of --dry-run --all');
  return { mode: 'move', options };
}

/** 1 when something failed, stopped the run or is missing afterwards; chats skipped as in use are not failures. */
export const exitCodeOf = (summary: RunSummary): number => (summary.failed > 0 || summary.stopped !== null || summary.fewer ? 1 : 0);

/** The exit code; for --verify, 1 when it found something. */
export async function main(argv: readonly string[]): Promise<number> {
  const command = parseArgs(argv);
  if (command.mode === 'help') {
    console.log(USAGE);
    return 0;
  }
  if (command.mode === 'verify') {
    const { problems, runs } = await runVerify();
    const clean = Object.keys(problems).length === 0;
    console.log(`MOVE-CHATS verify: ${clean ? 'clean' : 'found problems'}${runs.length > 0 ? `; runs ${runs.map(({ id }) => id).join(' ')}` : ''}`);
    return clean ? 0 : 1;
  }
  const runId = command.mode === 'revert' ? command.options.runId : command.options.asRun ?? createId();
  // Before the first write, so that a run that dies halfway has said which one it was.
  console.log(`MOVE-CHATS ${command.options.dryRun ? 'dry-run' : command.mode} ${runId}: started`);
  const summary = command.mode === 'revert' ? await runRevert(command.options) : await runMove({ ...command.options, asRun: runId });
  console.log(publicResult(command.mode, summary));
  return exitCodeOf(summary);
}

// Only when run directly. `main` is bun's; @types/node, which scripts/tsconfig.json checks against, lacks it.
if ((import.meta as ImportMeta & { main?: boolean }).main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof UsageError ? `${error.message}\n\n${USAGE}` : `Stopped: ${describeError(error)}`);
      process.exit(1);
    },
  );
}
