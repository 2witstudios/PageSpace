/**
 * Agent messages (SLP-2): the imperative shell around `agent-message-policy.ts`.
 *
 * `notifyOwnerOfAgentMessage` is what `notify_user` calls once the agent's message is in its
 * conversation. It reads the person's preferences and timezone, spends one slot of their local
 * day's cap on the distributed rate limiter, asks the pure policy, records the outcome in
 * `agent_message_deliveries`, and — only when the outcome is `delivered` — raises the
 * AGENT_MESSAGE notification (bell, realtime toast/desktop, push, email).
 *
 * `releaseHeldAgentMessages` is the other half of quiet hours: the release cron calls it every
 * few minutes, and it raises each held notification whose quiet window has closed, exactly once
 * even when two ticks overlap (rows are claimed with FOR UPDATE SKIP LOCKED).
 *
 * The recipient is always the `userId` passed in — the person the agent run belongs to. Nothing
 * here accepts a second recipient.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNull, lt, lte, or } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import {
  agentMessageDeliveries,
  userAgentMessagePreferences,
  type AgentMessageDelivery,
} from '@pagespace/db/schema/agent-messages';
import { checkDistributedRateLimit, refundDistributedRateLimitAttempt } from '../security/distributed-rate-limit';
import { redactDbError } from '../logging/db-error-redaction';
import { loggers } from '../logging/logger-config';
import { createNotification } from './notifications';
import {
  decideAgentMessageDelivery,
  localDateKey,
  needsDailyCapCheck,
  resolveAgentMessagePreferences,
  resolveTimezone,
  type AgentMessageOutcome,
  type AgentMessagePreferences,
  type AgentMessagePreferencesPatch,
} from './agent-message-policy';

/**
 * The cap's rate-limit window. The bucket KEY carries the local date, so each local day has its
 * own counter; the window only has to outlast a day. A long window keeps the sliding-window
 * weighting of a bucket boundary that falls inside the day close to 1, so the count stays exact
 * for every cap up to 20 (weight ≥ 1 − 26h/30d ≈ 0.964; 20 × 0.036 < 1).
 */
const DAILY_CAP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export const agentMessageCapKey = (userId: string, localDate: string): string =>
  `agent-message:${userId}:${localDate}`;

/**
 * The most held notifications one release tick raises. Kept small so a tick finishes well inside
 * STALE_CLAIM_MS; each row's claim is also re-stamped just before its notification is raised.
 */
const RELEASE_BATCH = 50;
/**
 * A claim older than this whose notification was never recorded is taken over by a later tick:
 * the process that claimed it died (or timed out) between the claim and the raise.
 */
const STALE_CLAIM_MS = 10 * 60 * 1000;

export interface AgentMessageSettings {
  preferences: AgentMessagePreferences;
  /** The stored IANA zone, or null when none has been saved yet (the policy then uses UTC). */
  timezone: string | null;
  timezoneSource: 'browser' | 'manual' | null;
}

async function loadPreferenceRow(userId: string) {
  const [row] = await db
    .select({
      agentMessagesEnabled: userAgentMessagePreferences.agentMessagesEnabled,
      quietHoursEnabled: userAgentMessagePreferences.quietHoursEnabled,
      quietHoursStart: userAgentMessagePreferences.quietHoursStart,
      quietHoursEnd: userAgentMessagePreferences.quietHoursEnd,
      dailyCap: userAgentMessagePreferences.dailyCap,
    })
    .from(userAgentMessagePreferences)
    .where(eq(userAgentMessagePreferences.userId, userId))
    .limit(1);
  return row;
}

const asTimezoneSource = (value: string | null | undefined): 'browser' | 'manual' | null =>
  value === 'browser' || value === 'manual' ? value : null;

/** The person's agent-message settings as Settings shows them. */
export async function getAgentMessageSettings(userId: string): Promise<AgentMessageSettings> {
  const [row, [user]] = await Promise.all([
    loadPreferenceRow(userId),
    db.select({ timezone: users.timezone, timezoneSource: users.timezoneSource }).from(users).where(eq(users.id, userId)).limit(1),
  ]);
  return {
    preferences: resolveAgentMessagePreferences(row),
    timezone: user?.timezone ?? null,
    timezoneSource: asTimezoneSource(user?.timezoneSource),
  };
}

/**
 * Write the person's own preference row. A first write inserts the defaults plus the patch, so a
 * row created by one change never flips another field away from what the person had.
 */
export async function updateAgentMessagePreferences(
  userId: string,
  patch: AgentMessagePreferencesPatch,
): Promise<AgentMessagePreferences> {
  const current = resolveAgentMessagePreferences(await loadPreferenceRow(userId));
  const next: AgentMessagePreferences = { ...current, ...patch };
  await db
    .insert(userAgentMessagePreferences)
    .values({ userId, ...next })
    .onConflictDoUpdate({
      target: userAgentMessagePreferences.userId,
      set: { ...patch, updatedAt: new Date() },
    });
  return next;
}

export interface AgentMessageRequest {
  /** The owner of the run: the only person this can notify. */
  userId: string;
  /** The agent's AI_CHAT page; null for a Global Assistant conversation. */
  agentPageId: string | null;
  driveId: string | null;
  conversationId: string;
  /** The assistant message the notification opens at. */
  messageId: string;
  agentName: string;
  title: string;
  message: string;
}

export interface AgentMessageResult {
  status: AgentMessageOutcome;
  reason: string;
  deliveryId: string;
  notificationId?: string;
  /** Held only: when quiet hours end and the notification will be raised. */
  releaseAt?: Date;
}

function notificationMetadata(row: Pick<AgentMessageDelivery, 'agentPageId' | 'driveId' | 'conversationId' | 'messageId' | 'agentName' | 'title' | 'message'>) {
  return {
    agentPageId: row.agentPageId,
    conversationId: row.conversationId,
    messageId: row.messageId,
    agentName: row.agentName,
    driveId: row.driveId,
    // The email template reads these: it only receives metadata, not the row's title/message.
    messageTitle: row.title,
    messagePreview: row.message,
  };
}

async function raiseNotification(row: Pick<AgentMessageDelivery, 'userId' | 'agentPageId' | 'driveId' | 'conversationId' | 'messageId' | 'agentName' | 'title' | 'message'>) {
  return createNotification({
    userId: row.userId,
    type: 'AGENT_MESSAGE',
    title: `${row.agentName}: ${row.title}`,
    message: row.message,
    metadata: notificationMetadata(row),
    ...(row.agentPageId ? { pageId: row.agentPageId } : {}),
    ...(row.driveId ? { driveId: row.driveId } : {}),
  });
}

/**
 * Decide, record and (when delivered) raise the notification for one agent message.
 * `now` is injectable for tests; production passes nothing.
 */
export async function notifyOwnerOfAgentMessage(
  request: AgentMessageRequest,
  now: Date = new Date(),
): Promise<AgentMessageResult> {
  const [preferenceRow, [user]] = await Promise.all([
    loadPreferenceRow(request.userId),
    db.select({ timezone: users.timezone }).from(users).where(eq(users.id, request.userId)).limit(1),
  ]);
  const preferences = resolveAgentMessagePreferences(preferenceRow);
  const timezone = resolveTimezone(user?.timezone);

  let withinDailyCap = true;
  if (needsDailyCapCheck(preferences)) {
    const cap = await checkDistributedRateLimit(
      agentMessageCapKey(request.userId, localDateKey(now, timezone)),
      { maxAttempts: preferences.dailyCap, windowMs: DAILY_CAP_WINDOW_MS },
    );
    withinDailyCap = cap.allowed;
  }

  const decision = decideAgentMessageDelivery({ preferences, timezone, now, withinDailyCap });

  const [delivery] = await db
    .insert(agentMessageDeliveries)
    .values({
      userId: request.userId,
      agentPageId: request.agentPageId,
      driveId: request.driveId,
      conversationId: request.conversationId,
      messageId: request.messageId,
      agentName: request.agentName,
      title: request.title,
      message: request.message,
      outcome: decision.outcome,
      reason: decision.reason,
      localDate: decision.localDate,
      releaseAt: decision.outcome === 'held' ? decision.releaseAt : null,
      createdAt: now,
    })
    .returning({ id: agentMessageDeliveries.id });

  if (decision.outcome !== 'delivered') {
    return {
      status: decision.outcome,
      reason: decision.reason,
      deliveryId: delivery.id,
      ...(decision.outcome === 'held' ? { releaseAt: decision.releaseAt } : {}),
    };
  }

  let notification: Awaited<ReturnType<typeof raiseNotification>>;
  try {
    notification = await raiseNotification({ ...request });
  } catch (error) {
    // Nothing went out: record it as such and give the cap slot back, so the ledger never says
    // delivered for a notification that does not exist.
    await db
      .update(agentMessageDeliveries)
      .set({ outcome: 'dropped', reason: 'failed' })
      .where(eq(agentMessageDeliveries.id, delivery.id))
      .catch(() => undefined);
    await refundDistributedRateLimitAttempt(agentMessageCapKey(request.userId, decision.localDate), DAILY_CAP_WINDOW_MS);
    throw error;
  }
  await db
    .update(agentMessageDeliveries)
    .set({ notificationId: notification.id })
    .where(eq(agentMessageDeliveries.id, delivery.id));

  return { status: 'delivered', reason: decision.reason, deliveryId: delivery.id, notificationId: notification.id };
}

export interface ReleaseResult {
  released: number;
  dropped: number;
  failed: number;
}

/**
 * Raise every held agent-message notification whose quiet window has closed.
 *
 * - Rows are claimed (releasedAt stamped) under FOR UPDATE SKIP LOCKED, so overlapping ticks never
 *   take the same row, and each claim is re-stamped just before its notification is raised.
 * - A raised row is made FINAL in the same write that records its notification:
 *   `outcome='delivered', reason='released'`. Only `outcome='held'` rows are ever selected, so a
 *   released notification the person later deletes (notificationId goes back to NULL) is never
 *   raised again, and the row falls under the retention sweep like any other final row.
 * - A person who turned agent messages off since the hold gets nothing: the row becomes
 *   `dropped` / `opted_out_before_release`.
 * - A row whose notification could not be created is un-claimed so the next tick retries it, and
 *   a claim left by a process that died mid-tick (held, claimed over STALE_CLAIM_MS ago) is taken
 *   over. Delivery is therefore at-least-once: a crash between raising a notification and
 *   recording it can raise that one notification a second time, never more.
 */
export async function releaseHeldAgentMessages(now: Date = new Date()): Promise<ReleaseResult> {
  const claimed = await db.transaction(async (tx) => {
    const due = await tx
      .select({ id: agentMessageDeliveries.id })
      .from(agentMessageDeliveries)
      .where(and(
        eq(agentMessageDeliveries.outcome, 'held'),
        lte(agentMessageDeliveries.releaseAt, now),
        or(
          isNull(agentMessageDeliveries.releasedAt),
          lt(agentMessageDeliveries.releasedAt, new Date(now.getTime() - STALE_CLAIM_MS)),
        ),
      ))
      .orderBy(agentMessageDeliveries.releaseAt)
      .limit(RELEASE_BATCH)
      .for('update', { skipLocked: true });
    if (due.length === 0) return [];
    return tx
      .update(agentMessageDeliveries)
      .set({ releasedAt: now })
      .where(inArray(agentMessageDeliveries.id, due.map((row) => row.id)))
      .returning();
  });

  const result: ReleaseResult = { released: 0, dropped: 0, failed: 0 };
  for (const row of claimed) {
    try {
      const preferences = resolveAgentMessagePreferences(await loadPreferenceRow(row.userId));
      if (!preferences.agentMessagesEnabled) {
        await db
          .update(agentMessageDeliveries)
          .set({ outcome: 'dropped', reason: 'opted_out_before_release' })
          .where(eq(agentMessageDeliveries.id, row.id));
        result.dropped += 1;
        continue;
      }
      // Re-stamp this row's claim right before raising it, so a long batch never lets another
      // tick's stale-claim takeover reach it; a row no longer held was finished elsewhere.
      const [stillHeld] = await db
        .update(agentMessageDeliveries)
        .set({ releasedAt: new Date(Math.max(now.getTime(), Date.now())) })
        .where(and(eq(agentMessageDeliveries.id, row.id), eq(agentMessageDeliveries.outcome, 'held')))
        .returning({ id: agentMessageDeliveries.id });
      if (!stillHeld) continue;
      const notification = await raiseNotification(row);
      await db
        .update(agentMessageDeliveries)
        .set({ outcome: 'delivered', reason: 'released', notificationId: notification.id })
        .where(eq(agentMessageDeliveries.id, row.id));
      result.released += 1;
    } catch (error) {
      // Redacted: a Drizzle error message carries the bound parameters (the agent's text about the person).
      loggers.api.error('Failed to release held agent message', { deliveryId: row.id, ...redactDbError(error) });
      await db
        .update(agentMessageDeliveries)
        .set({ releasedAt: null })
        .where(eq(agentMessageDeliveries.id, row.id))
        .catch(() => undefined);
      result.failed += 1;
    }
  }
  return result;
}
