/**
 * The agent-wakeups cron, as a list of composable steps.
 *
 * `/api/cron/agent-wakeups` runs `WAKEUP_CRON_STEPS` in order, every minute.
 * Each step is independent and failure-isolated (`runWakeupCronSteps`), so a
 * later slice can add its own step (SLP-2: release held notifications) without
 * touching the others.
 *
 * DELIVERY IS AT MOST ONCE PER FIRE. `claimDueWakeups` moves due rows
 * pending → firing in one statement over `FOR UPDATE SKIP LOCKED`, so two
 * concurrent cron invocations claim disjoint rows. Every settle is guarded on
 * `status = 'firing'`, so a cancel that lands mid-delivery wins. The dispatch's
 * message id is minted once per fire and kept across retries, and the dispatch
 * route answers a replayed id as already delivered — so a row reset after being
 * stuck cannot put a second copy of the turn into the conversation.
 */

import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, gt, lte, sql, type SQL } from '@pagespace/db/operators';
import { agentWakeups, type AgentWatchChange, type AgentWatchSpec } from '@pagespace/db/schema/agent-wakeups';
import { conversations } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { automationActor, inDrives } from '@pagespace/lib/permissions/access-actor';
import { findDriveTrashedReason } from '@pagespace/lib/services/trashed-drive-workflows';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { WAKEUP_LIMITS, decideWatchFireWindow } from './wakeup-policy';
import { composeWakeupTurn } from './wakeup-message';
import { pageOfOwnChat } from '@/lib/conversations/page-of-chat';
import { watchBar } from './watching-agents';
import { dispatchWakeupTurn, type WakeupDispatcher } from './wakeup-dispatch';

const logger = loggers.ai.child({ module: 'agent-wakeups' });

/**
 * An instant as a `timestamp` (without time zone) literal holding UTC wall time — what Drizzle's `mode: 'date'`
 * columns store. Raw `sql` params skip the column's mapper, and the driver would otherwise send local time with an
 * offset that the cast to `timestamp` silently drops.
 */
function utcTimestamp(instant: Date): SQL {
  return sql`(${instant.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
}

/** One composable unit of the cron. Its result is reported under its name. */
export interface WakeupCronStep {
  name: string;
  run: (now: Date) => Promise<Record<string, unknown>>;
}

/** Run every step in order; a step that throws is reported and the rest still run. */
export async function runWakeupCronSteps(
  steps: readonly WakeupCronStep[],
  now: Date,
): Promise<Record<string, Record<string, unknown>>> {
  const results: Record<string, Record<string, unknown>> = {};
  for (const step of steps) {
    try {
      results[step.name] = await step.run(now);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`agent wakeups cron: step ${step.name} failed`, error instanceof Error ? error : undefined);
      results[step.name] = { error: message };
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Maintenance steps
// ---------------------------------------------------------------------------

/** Pending rows past `expiresAt` become `expired` (a watch's lifetime, a timed wakeup's grace). */
export function expireWakeupsStep(): WakeupCronStep {
  return {
    name: 'expire',
    run: async (now) => {
      const rows = await db
        .update(agentWakeups)
        .set({ status: 'expired', fireAt: null, updatedAt: now })
        .where(and(eq(agentWakeups.status, 'pending'), lte(agentWakeups.expiresAt, now)))
        .returning({ id: agentWakeups.id });
      return { expired: rows.length };
    },
  };
}

/**
 * Rows stuck in `firing` for more than 10 minutes are reset so they deliver
 * again (same message id, so a delivery that did land is not repeated), unless
 * the fire is out of attempts: a timed wakeup is then `failed`; a watch drops
 * that burst and stays active.
 */
export function resetStuckWakeupsStep(): WakeupCronStep {
  return {
    name: 'resetStuck',
    run: async (now) => {
      const cutoff = new Date(now.getTime() - WAKEUP_LIMITS.stuckFiringMs);
      const stuck = and(eq(agentWakeups.status, 'firing'), lte(agentWakeups.claimedAt, cutoff));
      const exhausted = sql`${agentWakeups.attempts} >= ${WAKEUP_LIMITS.maxDeliveryAttempts}`;
      const gaveUp = `Delivery was stuck and gave up after ${WAKEUP_LIMITS.maxDeliveryAttempts} attempts.`;

      const failed = await db
        .update(agentWakeups)
        .set({ status: 'failed', claimedAt: null, error: gaveUp, updatedAt: now })
        .where(and(stuck, eq(agentWakeups.kind, 'at'), exhausted))
        .returning({ id: agentWakeups.id });
      const dropped = await db
        .update(agentWakeups)
        .set({ status: 'pending', claimedAt: null, attempts: 0, deliveryMessageId: null, inflightChanges: [], inflightOverflow: 0, fireAt: rearmWatch(now), error: gaveUp, updatedAt: now })
        .where(and(stuck, eq(agentWakeups.kind, 'watch'), exhausted))
        .returning({ id: agentWakeups.id });
      const reset = await db
        .update(agentWakeups)
        .set({
          status: 'pending',
          claimedAt: null,
          // A timed wakeup keeps its past fireAt and is re-claimed next tick; a watch re-fires its in-flight burst now.
          fireAt: sql`COALESCE(${agentWakeups.fireAt}, ${utcTimestamp(now)})`,
          updatedAt: now,
        })
        .where(stuck)
        .returning({ id: agentWakeups.id });
      return { reset: reset.length, failed: failed.length, dropped: dropped.length };
    },
  };
}

/** A watch at its 24-fires-per-day cap holds its next fire until its window ends. */
export function deferCappedWatchesStep(): WakeupCronStep {
  return {
    name: 'deferCappedWatches',
    run: async (now) => {
      const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const rows = await db
        .update(agentWakeups)
        .set({ fireAt: sql`${agentWakeups.windowStartedAt} + interval '24 hours'`, updatedAt: now })
        .where(
          and(
            eq(agentWakeups.kind, 'watch'),
            eq(agentWakeups.status, 'pending'),
            lte(agentWakeups.fireAt, now),
            sql`${agentWakeups.windowFireCount} >= ${WAKEUP_LIMITS.watchMaxFiresPerDay}`,
            gt(agentWakeups.windowStartedAt, dayAgo),
          ),
        )
        .returning({ id: agentWakeups.id });
      return { deferred: rows.length };
    },
  };
}

// ---------------------------------------------------------------------------
// Claim
// ---------------------------------------------------------------------------

export interface ClaimedWakeup {
  id: string;
  userId: string;
  agentPageId: string | null;
  conversationId: string;
  driveId: string | null;
  kind: 'at' | 'watch';
  prompt: string;
  watch: AgentWatchSpec | null;
  createdBy: 'agent' | 'dream';
  createdAt: Date;
  expiresAt: Date | null;
  attempts: number;
  deliveryMessageId: string;
  windowStartedAt: Date | null;
  windowFireCount: number;
  claimedChanges: AgentWatchChange[];
  claimedOverflow: number;
  /** When the newest change came that waits for the next burst; null when none waits. */
  newestWaitingAt: string | null;
}

interface ClaimRow extends Record<string, unknown> {
  id: string;
  userId: string;
  agentPageId: string | null;
  conversationId: string;
  driveId: string | null;
  kind: 'at' | 'watch';
  prompt: string;
  watch: AgentWatchSpec | null;
  createdBy: 'agent' | 'dream';
  createdAt: Date | string;
  expiresAt: Date | string | null;
  attempts: number;
  deliveryMessageId: string | null;
  windowStartedAt: Date | string | null;
  windowFireCount: number;
  claimedChanges: AgentWatchChange[] | null;
  claimedOverflow: number | null;
  newestWaitingAt: string | null;
}

/** A raw `timestamp` (UTC wall time, no zone) from `db.execute`, as the instant it stores. */
function asDate(value: Date | string): Date {
  if (value instanceof Date) return value;
  const hasZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/.test(value);
  return new Date(hasZone ? value : `${value.replace(' ', 'T')}Z`);
}

/**
 * Atomically claim up to `limit` due rows, pending → firing. On a fire's first
 * claim a watch's buffered changes move into `inflightChanges` in the same
 * statement, so changes that arrive during delivery start the next burst; the
 * in-flight burst survives until the fire settles, and a retry re-delivers it
 * unchanged under the same message id.
 */
export async function claimDueWakeups(input: {
  now: Date;
  limit: number;
  /** Restrict to these conversations (targeted runs and tests). */
  scopeIds?: readonly string[];
}): Promise<ClaimedWakeup[]> {
  const { now, limit } = input;
  const scope =
    input.scopeIds && input.scopeIds.length > 0
      ? sql`AND "conversationId" IN (${sql.join(input.scopeIds.map((id) => sql`${id}`), sql`, `)})`
      : sql``;

  const cap = WAKEUP_LIMITS.watchBufferCap;
  const result = await db.execute<ClaimRow>(sql`
    WITH due AS (
      SELECT id
      FROM agent_wakeups
      WHERE status = 'pending' AND "fireAt" IS NOT NULL AND "fireAt" <= ${utcTimestamp(now)} ${scope}
      ORDER BY "fireAt" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE agent_wakeups AS w SET
      status = 'firing',
      "claimedAt" = ${utcTimestamp(now)},
      attempts = w.attempts + 1,
      -- A FIRST claim of a fire (no message id yet) moves the buffer into the in-flight burst. A RETRY of the same
      -- fire (its message id already minted) re-delivers the in-flight burst ALONE: if the earlier attempt did land,
      -- the dispatch answers the reused id as already delivered, and anything merged now would be lost with it.
      -- Changes that arrived meanwhile stay pending and start the next burst (re-armed when this fire settles).
      "inflightChanges" = CASE WHEN w.kind = 'watch' AND w."deliveryMessageId" IS NULL THEN (
        SELECT COALESCE(jsonb_agg(t.e ORDER BY t.i), '[]'::jsonb)
        FROM jsonb_array_elements(w."inflightChanges" || w."pendingChanges") WITH ORDINALITY AS t(e, i)
        WHERE t.i <= ${cap}
      ) ELSE w."inflightChanges" END,
      "inflightOverflow" = CASE WHEN w.kind = 'watch' AND w."deliveryMessageId" IS NULL THEN
        w."inflightOverflow" + w."pendingOverflow"
          + GREATEST(0, jsonb_array_length(w."inflightChanges") + jsonb_array_length(w."pendingChanges") - ${cap})
      ELSE w."inflightOverflow" END,
      "pendingChanges" = CASE WHEN w.kind = 'watch' AND w."deliveryMessageId" IS NULL THEN '[]'::jsonb ELSE w."pendingChanges" END,
      "pendingOverflow" = CASE WHEN w.kind = 'watch' AND w."deliveryMessageId" IS NULL THEN 0 ELSE w."pendingOverflow" END,
      "fireAt" = CASE WHEN w.kind = 'watch' THEN NULL ELSE w."fireAt" END,
      "updatedAt" = ${utcTimestamp(now)}
    FROM due
    WHERE w.id = due.id
    RETURNING w.id, w."userId", w."agentPageId", w."conversationId", w."driveId", w.kind, w.prompt, w.watch,
      w."createdBy", w."createdAt", w."expiresAt", w.attempts, w."deliveryMessageId", w."windowStartedAt", w."windowFireCount",
      w."inflightChanges" AS "claimedChanges", w."inflightOverflow" AS "claimedOverflow",
      w."pendingChanges" -> -1 ->> 'at' AS "newestWaitingAt"
  `);

  const claimed: ClaimedWakeup[] = [];
  for (const row of result.rows) {
    let deliveryMessageId = row.deliveryMessageId;
    if (!deliveryMessageId) {
      // Minted once per fire and kept across retries: the dispatch's idempotency key.
      deliveryMessageId = createId();
      await db
        .update(agentWakeups)
        .set({ deliveryMessageId })
        .where(and(eq(agentWakeups.id, row.id), sql`${agentWakeups.deliveryMessageId} IS NULL`));
    }
    claimed.push({
      id: row.id,
      userId: row.userId,
      agentPageId: row.agentPageId,
      conversationId: row.conversationId,
      driveId: row.driveId,
      kind: row.kind,
      prompt: row.prompt,
      watch: row.watch,
      createdBy: row.createdBy,
      createdAt: asDate(row.createdAt),
      expiresAt: row.expiresAt === null ? null : asDate(row.expiresAt),
      attempts: Number(row.attempts),
      deliveryMessageId,
      windowStartedAt: row.windowStartedAt === null ? null : asDate(row.windowStartedAt),
      windowFireCount: Number(row.windowFireCount),
      claimedChanges: row.claimedChanges ?? [],
      claimedOverflow: Number(row.claimedOverflow ?? 0),
      newestWaitingAt: row.newestWaitingAt,
    });
  }
  return claimed;
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export interface WakeupDeliveryDeps {
  dispatch: WakeupDispatcher;
  /** Fire-time re-check: can the owner still use this agent? Centralized permissions. */
  canViewAgent: (input: { userId: string; agentPageId: string; agentDriveId: string }) => Promise<boolean>;
  ownerTimezone: (userId: string) => Promise<string | null>;
  scopeIds?: readonly string[];
}

export const defaultWakeupDeliveryDeps: WakeupDeliveryDeps = {
  dispatch: dispatchWakeupTurn,
  canViewAgent: ({ userId, agentPageId, agentDriveId }) =>
    canUserViewPage(automationActor(userId, 'agent-wakeup', inDrives(agentDriveId)), agentPageId),
  ownerTimezone: async (userId) => {
    const [row] = await db.select({ timezone: users.timezone }).from(users).where(eq(users.id, userId)).limit(1);
    return row?.timezone ?? null;
  },
};

type Outcome =
  | { kind: 'delivered' }
  | { kind: 'skipped' }
  /** Access is gone: the row is terminal whatever its kind. */
  | { kind: 'revoked'; error: string }
  /** This fire is refused (credits, rate limit, bad request, the agent's drive in the trash): a timed wakeup is over, a watch stays. */
  | { kind: 'refused'; error: string }
  /** Could not reach the pipeline, or it errored: retry within the attempt budget. */
  | { kind: 'transient'; error: string }
  /** Its chat is on no page yet: tried again until `heldUntil`, and no attempt is used up. */
  | { kind: 'held'; error: string };

/**
 * When a watch's fire settles back to active: if changes are waiting in its buffer (they arrived while the fire was
 * being delivered, or during a retry), arm the next burst; otherwise leave `fireAt` as it is.
 */
function rearmWatch(now: Date): SQL {
  const armAt = utcTimestamp(new Date(now.getTime() + WAKEUP_LIMITS.watchDebounceMs));
  return sql`CASE WHEN jsonb_array_length(${agentWakeups.pendingChanges}) > 0 OR ${agentWakeups.pendingOverflow} > 0
    THEN COALESCE(${agentWakeups.fireAt}, ${armAt}) ELSE ${agentWakeups.fireAt} END`;
}

const MAX_CLAIM_PER_TICK = 50;
const DELIVERY_CONCURRENCY = 5;
const RETRY_DELAY_MS = 60 * 1000;
const HELD_RETRY_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HELD_WATCH_MS = DAY_MS;
const HELD_WATCH_MAX_MS = 7 * DAY_MS;

/**
 * A timed wakeup waits until its own end. A watch waits until a day after the newest change it has to report, in this
 * burst or waiting for the next, so that a new change is not dropped with an old one; but never longer than a week after
 * the first change of this burst, however many follow.
 */
function heldUntil(wakeup: ClaimedWakeup): number {
  if (wakeup.kind === 'at') return wakeup.expiresAt?.getTime() ?? 0;
  const first = wakeup.claimedChanges.at(0);
  const newest = wakeup.newestWaitingAt ?? wakeup.claimedChanges.at(-1)?.at;
  if (!first || !newest) return 0;
  return Math.min(Date.parse(newest) + HELD_WATCH_MS, Date.parse(first.at) + HELD_WATCH_MAX_MS);
}

/** Claim every due row and deliver it, five at a time. */
export function deliverDueWakeupsStep(deps: WakeupDeliveryDeps = defaultWakeupDeliveryDeps): WakeupCronStep {
  return {
    name: 'deliver',
    run: async (now) => {
      const claimed = await claimDueWakeups({ now, limit: MAX_CLAIM_PER_TICK, scopeIds: deps.scopeIds });
      const tally = { claimed: claimed.length, delivered: 0, skipped: 0, failed: 0, retrying: 0 };
      for (let i = 0; i < claimed.length; i += DELIVERY_CONCURRENCY) {
        const batch = claimed.slice(i, i + DELIVERY_CONCURRENCY);
        const settled = await Promise.allSettled(batch.map((wakeup) => deliverOne(wakeup, deps, now)));
        settled.forEach((result, index) => {
          if (result.status === 'fulfilled') {
            tally[result.value] += 1;
          } else {
            tally.failed += 1;
            logger.error('agent wakeups: delivery crashed', result.reason instanceof Error ? result.reason : undefined, {
              wakeupId: batch[index].id,
            });
          }
        });
      }
      return tally;
    },
  };
}

async function deliverOne(
  wakeup: ClaimedWakeup,
  deps: WakeupDeliveryDeps,
  now: Date,
): Promise<'delivered' | 'skipped' | 'failed' | 'retrying'> {
  let outcome: Outcome;
  try {
    outcome = await attemptDelivery(wakeup, deps, now);
  } catch (error) {
    outcome = { kind: 'transient', error: error instanceof Error ? error.message : 'Delivery failed' };
  }
  return settle(wakeup, outcome, now);
}

async function attemptDelivery(wakeup: ClaimedWakeup, deps: WakeupDeliveryDeps, now: Date): Promise<Outcome> {
  const [conversation] = await db
    .select({ userId: conversations.userId, isActive: conversations.isActive })
    .from(conversations)
    .where(eq(conversations.id, wakeup.conversationId))
    .limit(1);
  if (!conversation || !conversation.isActive) {
    return { kind: 'revoked', error: 'The conversation this wakeup belonged to was deleted.' };
  }
  if (conversation.userId !== wakeup.userId) {
    return { kind: 'revoked', error: 'The conversation no longer belongs to the person who scheduled this wakeup.' };
  }

  // A wakeup recorded without a page belongs to the agent of the page its chat is on.
  const agentPageId = wakeup.agentPageId ?? (await pageOfOwnChat(wakeup.userId, wakeup.conversationId));
  if (agentPageId === null) {
    if (now.getTime() + HELD_RETRY_MS < heldUntil(wakeup)) return { kind: 'held', error: 'The conversation this wakeup belongs to is not on a page yet.' };
    logger.error('agent wakeups: the chat of a wakeup is on no page', undefined, { wakeupId: wakeup.id, conversationId: wakeup.conversationId });
    return { kind: 'revoked', error: 'The conversation this wakeup belonged to has no agent any more.' };
  }

  const [agent] = await db
    .select({ driveId: pages.driveId, isTrashed: pages.isTrashed, type: pages.type })
    .from(pages)
    .where(eq(pages.id, agentPageId))
    .limit(1);
  if (!agent || agent.isTrashed || agent.type !== 'AI_CHAT') {
    return { kind: 'revoked', error: 'The agent was deleted or is no longer an agent.' };
  }
  const allowed = await deps.canViewAgent({ userId: wakeup.userId, agentPageId, agentDriveId: agent.driveId });
  if (!allowed) {
    return { kind: 'revoked', error: 'The owner can no longer open this agent, so the wakeup was not delivered.' };
  }

  // Passed over with the reason, like a run of a workflow that comes due in the trash: nothing fires late after a restore.
  const trashedReason = await findDriveTrashedReason(agent.driveId);
  if (trashedReason) return { kind: 'refused', error: trashedReason };

  if (wakeup.kind === 'watch' && wakeup.claimedChanges.length === 0 && wakeup.claimedOverflow === 0) {
    return { kind: 'skipped' };
  }
  // The agent may have left the drive, Imago been turned off there, or the drive been trashed, since the changes were collected: they are dropped, and the watch stays.
  if (wakeup.kind === 'watch' && wakeup.driveId && (await watchBar({ agentPageId, userId: wakeup.userId }, wakeup.driveId))) {
    return { kind: 'skipped' };
  }

  const turn = composeWakeupTurn({
    wakeupId: wakeup.id,
    kind: wakeup.kind,
    prompt: wakeup.prompt,
    createdAt: wakeup.createdAt,
    createdBy: wakeup.createdBy,
    timezone: await deps.ownerTimezone(wakeup.userId),
    changes: wakeup.claimedChanges,
    overflow: wakeup.claimedOverflow,
    targetTitles: wakeup.watch?.targetTitles ?? [],
  });

  const result = await deps.dispatch({
    actingUserId: wakeup.userId,
    conversationId: wakeup.conversationId,
    agentPageId,
    messageId: wakeup.deliveryMessageId,
    turn,
  });
  if (result.ok) return { kind: 'delivered' };
  if (result.status === 0 || result.status >= 500) return { kind: 'transient', error: result.detail };
  if (result.status === 401 || result.status === 403 || result.status === 404) {
    return { kind: 'revoked', error: result.detail };
  }
  return { kind: 'refused', error: result.detail };
}

/** Record the outcome. Every write is guarded on `firing`, so a cancel mid-delivery stands. */
async function settle(
  wakeup: ClaimedWakeup,
  outcome: Outcome,
  now: Date,
): Promise<'delivered' | 'skipped' | 'failed' | 'retrying'> {
  const stillFiring = and(eq(agentWakeups.id, wakeup.id), eq(agentWakeups.status, 'firing'));
  const isWatch = wakeup.kind === 'watch';

  if (outcome.kind === 'delivered') {
    if (!isWatch) {
      await db
        .update(agentWakeups)
        .set({ status: 'fired', firedAt: now, error: null, claimedAt: null, fireCount: sql`${agentWakeups.fireCount} + 1`, updatedAt: now })
        .where(stillFiring);
    } else {
      const window = decideWatchFireWindow({ now, windowStartedAt: wakeup.windowStartedAt, windowFireCount: wakeup.windowFireCount });
      const next = window.allowed ? window : { windowStartedAt: wakeup.windowStartedAt ?? now, windowFireCount: wakeup.windowFireCount + 1 };
      await db
        .update(agentWakeups)
        .set({
          status: 'pending',
          firedAt: now,
          error: null,
          claimedAt: null,
          attempts: 0,
          deliveryMessageId: null,
          inflightChanges: [],
          inflightOverflow: 0,
          fireAt: rearmWatch(now),
          fireCount: sql`${agentWakeups.fireCount} + 1`,
          windowStartedAt: next.windowStartedAt,
          windowFireCount: next.windowFireCount,
          updatedAt: now,
        })
        .where(stillFiring);
    }
    return 'delivered';
  }

  if (outcome.kind === 'skipped') {
    await db
      .update(agentWakeups)
      .set({ status: 'pending', claimedAt: null, attempts: 0, deliveryMessageId: null, inflightChanges: [], inflightOverflow: 0, fireAt: rearmWatch(now), updatedAt: now })
      .where(stillFiring);
    return 'skipped';
  }

  logger.warn('agent wakeups: delivery did not land', { wakeupId: wakeup.id, outcome: outcome.kind, error: outcome.error });

  if (outcome.kind === 'held') {
    // The SAME fire again later, with the attempt given back.
    await db
      .update(agentWakeups)
      .set({
        status: 'pending',
        claimedAt: null,
        error: outcome.error,
        attempts: sql`GREATEST(${agentWakeups.attempts} - 1, 0)`,
        fireAt: new Date(now.getTime() + HELD_RETRY_MS),
        updatedAt: now,
      })
      .where(stillFiring);
    return 'retrying';
  }

  const terminal =
    outcome.kind === 'revoked' ||
    (!isWatch && outcome.kind === 'refused') ||
    (!isWatch && outcome.kind === 'transient' && wakeup.attempts >= WAKEUP_LIMITS.maxDeliveryAttempts);
  if (terminal) {
    await db
      .update(agentWakeups)
      .set({ status: 'failed', error: outcome.error, claimedAt: null, fireAt: null, inflightChanges: [], inflightOverflow: 0, updatedAt: now })
      .where(stillFiring);
    return 'failed';
  }

  if (outcome.kind === 'transient' && wakeup.attempts < WAKEUP_LIMITS.maxDeliveryAttempts) {
    // Retry the SAME fire (same message id, same in-flight burst) a minute out.
    await db
      .update(agentWakeups)
      .set({
        status: 'pending',
        claimedAt: null,
        error: outcome.error,
        fireAt: new Date(now.getTime() + RETRY_DELAY_MS),
        updatedAt: now,
      })
      .where(stillFiring);
    return 'retrying';
  }

  // A watch whose burst was refused, or ran out of attempts: drop that burst, stay active.
  await db
    .update(agentWakeups)
    .set({ status: 'pending', error: outcome.error, claimedAt: null, attempts: 0, deliveryMessageId: null, inflightChanges: [], inflightOverflow: 0, fireAt: rearmWatch(now), updatedAt: now })
    .where(stillFiring);
  return 'failed';
}

/** The steps `/api/cron/agent-wakeups` runs, in order. Later slices append theirs. */
export function buildWakeupCronSteps(deps: WakeupDeliveryDeps = defaultWakeupDeliveryDeps): WakeupCronStep[] {
  return [expireWakeupsStep(), resetStuckWakeupsStep(), deferCappedWatchesStep(), deliverDueWakeupsStep(deps)];
}
