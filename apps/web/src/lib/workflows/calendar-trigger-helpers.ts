import type { db as DbType } from '@pagespace/db/db';
import { asc, desc, eq, and, inArray, ne, gt, sql } from '@pagespace/db/operators';
import { workflows } from '@pagespace/db/schema/workflows';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { expandOccurrences, type RecurrenceRule } from './recurrence-utils';
import { editTakesOver, lockWorkflowForEdit } from './run-definition';
import { DEFAULT_TRIGGER_PROMPT } from './core/run-definition';
import { validateAgentTrigger, type AgentTriggerPayload, type CanViewPage, type IsAgentClosed } from './agent-trigger-shared';

const TRIGGER_HORIZON_DAYS = 180;

/** The cancelled run that keeps a series' agent setup when it stopped repeating before the agent ran. */
const ENDED_BEFORE_RUNNING = 'The event stopped repeating after its first day';

type Tx = Parameters<Parameters<typeof DbType.transaction>[0]>[0];
type DbOrTx = typeof DbType | Tx;

/** @deprecated Use AgentTriggerPayload from agent-trigger-shared. Kept as an alias for call sites. */
export type CalendarAgentTriggerInput = AgentTriggerPayload;

export interface CreateCalendarTriggerWorkflowParams {
  tx: Tx;
  driveId: string;
  scheduledById: string;
  calendarEventId: string;
  triggerAt: Date;
  occurrenceDate?: Date;
  timezone: string;
  agentTrigger: CalendarAgentTriggerInput;
}

/**
 * Atomically write the workflows row (execution payload) and a single
 * calendar_triggers row inside a caller-supplied transaction. Used for
 * one-shot (non-recurring) events. Pass occurrenceDate when creating an
 * individual occurrence row for a recurring event (e.g. the refill path).
 * Validation is the caller's responsibility.
 */
export async function createCalendarTriggerWorkflow(
  params: CreateCalendarTriggerWorkflowParams,
): Promise<{ workflowId: string; triggerId: string }> {
  const { tx, driveId, scheduledById, calendarEventId, triggerAt, occurrenceDate, timezone, agentTrigger } = params;
  const triggerPrompt = agentTrigger.prompt || DEFAULT_TRIGGER_PROMPT;

  const [createdWorkflow] = await tx.insert(workflows).values({
    driveId,
    createdBy: scheduledById,
    name: `calendar-trigger-${calendarEventId}`,
    agentPageId: agentTrigger.agentPageId,
    prompt: triggerPrompt,
    instructionPageId: agentTrigger.instructionPageId ?? null,
    contextPageIds: agentTrigger.contextPageIds ?? [],
    triggerType: 'cron',
    timezone,
    isEnabled: true,
  }).returning({ id: workflows.id });

  const [createdTrigger] = await tx.insert(calendarTriggers).values({
    workflowId: createdWorkflow.id,
    calendarEventId,
    driveId,
    scheduledById,
    triggerAt,
    ...(occurrenceDate ? { occurrenceDate } : {}),
  }).returning({ id: calendarTriggers.id });

  return { workflowId: createdWorkflow.id, triggerId: createdTrigger.id };
}

/**
 * Batch-insert one calendar_triggers row per occurrence date. All rows share
 * the same workflowId (the workflows row is already written by the caller).
 * Uses ON CONFLICT DO NOTHING — safe to call repeatedly for the same event;
 * already-fired occurrences are not re-inserted.
 */
export async function bulkCreateOccurrenceTriggerRows(
  database: DbOrTx,
  params: {
    workflowId: string;
    calendarEventId: string;
    driveId: string;
    /** Null once the scheduler's account is deleted ([D-OW-36]): the occurrence is then skipped owner-left. */
    scheduledById: string | null;
    occurrences: Date[];
  },
): Promise<void> {
  if (params.occurrences.length === 0) return;

  await database
    .insert(calendarTriggers)
    .values(
      params.occurrences.map((date) => ({
        workflowId: params.workflowId,
        calendarEventId: params.calendarEventId,
        driveId: params.driveId,
        scheduledById: params.scheduledById,
        triggerAt: date,
        occurrenceDate: date,
      })),
    )
    .onConflictDoNothing();
}

export interface ValidateCalendarAgentTriggerParams {
  driveId: string;
  agentTrigger: CalendarAgentTriggerInput;
  canViewPage: CanViewPage;
  isAgentClosed: IsAgentClosed;
  /** The event whose trigger is being edited, if it exists: the pages already on its trigger are not checked again. */
  calendarEventId?: string;
}

/**
 * Pre-write validation for calendar agent triggers. Thin wrapper over the
 * shared validateAgentTrigger so the REST POST, the AI create_calendar_event
 * tool, and the cron workflow tool can never drift on what's accepted.
 */
export async function validateCalendarAgentTrigger(
  database: typeof DbType,
  params: ValidateCalendarAgentTriggerParams,
): Promise<{ agentPageId: string }> {
  const [kept] = params.calendarEventId
    ? await database
      .select({ instructionPageId: workflows.instructionPageId, contextPageIds: workflows.contextPageIds })
      .from(calendarTriggers)
      .innerJoin(workflows, eq(workflows.id, calendarTriggers.workflowId))
      .where(eq(calendarTriggers.calendarEventId, params.calendarEventId))
      .limit(1)
    : [];
  return validateAgentTrigger(database, {
    driveId: params.driveId,
    agentTrigger: params.agentTrigger,
    canViewPage: params.canViewPage,
    isAgentClosed: params.isAgentClosed,
    kept,
    entityLabel: 'event',
  });
}

/**
 * Remove the agent trigger from a calendar event. Deletes the linked workflows
 * row(s); FK cascade drops the calendar_triggers rows. Treats a no-op
 * (no triggers exist) as success so callers don't need a pre-check.
 */
export async function removeCalendarTrigger(
  database: DbOrTx,
  calendarEventId: string,
): Promise<void> {
  const triggerRows = await database
    .select({ workflowId: calendarTriggers.workflowId })
    .from(calendarTriggers)
    .where(eq(calendarTriggers.calendarEventId, calendarEventId));

  if (triggerRows.length === 0) return;

  const workflowIds = [...new Set(triggerRows.map((r) => r.workflowId))];
  await database.delete(workflows).where(inArray(workflows.id, workflowIds));
}

/**
 * An event's trigger rows, newest first, with its workflow held: read this way before writing rows that take their
 * person from the rows there are, so an edit or a reassignment made at the same moment is seen. Null when it has none.
 *
 * The order is always the event, its workflow, its rows. An event edit already holds the event when it gets here, and
 * adding rows needs the event too, so taking the workflow first could leave the two waiting for each other.
 */
async function lockEventTrigger(tx: Tx, calendarEventId: string) {
  await tx.select({ id: calendarEvents.id }).from(calendarEvents).where(eq(calendarEvents.id, calendarEventId)).for('no key update');
  const read = () => tx
    .select({
      id: calendarTriggers.id,
      workflowId: calendarTriggers.workflowId,
      driveId: calendarTriggers.driveId,
      scheduledById: calendarTriggers.scheduledById,
    })
    .from(calendarTriggers)
    .where(eq(calendarTriggers.calendarEventId, calendarEventId))
    .orderBy(desc(calendarTriggers.triggerAt));

  let [newest] = await read();
  while (newest) {
    const { workflowId } = newest;
    const workflow = await lockWorkflowForEdit(tx, workflowId);
    const rows = await read();
    if (rows[0]?.workflowId === workflowId) return { workflowId, workflow, rows };
    // The trigger was removed, or removed and set up again, while this waited.
    [newest] = rows;
  }
  return null;
}

/** Add the days a repeating event's trigger is missing up to `horizon`, for the person of its newest row. */
export async function refillEventTrigger(database: typeof DbType, calendarEventId: string, now: Date, horizon: Date): Promise<void> {
  await database.transaction(async (tx) => {
    const trigger = await lockEventTrigger(tx, calendarEventId);
    if (!trigger) return;
    const [event] = await tx.select().from(calendarEvents).where(eq(calendarEvents.id, calendarEventId));
    if (!event?.recurrenceRule || event.isTrashed) return;
    const [{ workflowId, driveId, scheduledById }] = trigger.rows;
    await bulkCreateOccurrenceTriggerRows(tx, {
      workflowId, calendarEventId, driveId, scheduledById,
      occurrences: expandOccurrences(event.recurrenceRule, event.startAt, now, horizon, event.recurrenceExceptions ?? []),
    });
  });
}

/** A setup kept by ENDED_BEFORE_RUNNING waits again once its event has a start still to come. */
async function wakeKeptSetup(
  tx: Tx,
  calendarEventId: string,
  startAt: Date,
): Promise<void> {
  if (startAt.getTime() <= Date.now()) return;
  await tx.delete(workflowRuns).where(and(
    eq(workflowRuns.sourceTable, 'calendarTriggers'),
    eq(workflowRuns.status, 'cancelled'),
    eq(workflowRuns.error, ENDED_BEFORE_RUNNING),
    inArray(
      workflowRuns.sourceId,
      tx.select({ id: calendarTriggers.id }).from(calendarTriggers).where(eq(calendarTriggers.calendarEventId, calendarEventId)),
    ),
  ));
}

export interface UpsertCalendarTriggerWorkflowParams {
  driveId: string;
  /** Who is saving. The trigger runs as them when it is new, or when this changes what its run does. */
  scheduledById: string;
  calendarEventId: string;
  triggerAt: Date;
  timezone: string;
  agentTrigger: CalendarAgentTriggerInput;
  recurrenceRule?: RecurrenceRule | null;
  recurrenceExceptions?: string[];
}

export interface CalendarTriggerWorkflowResult {
  workflowId: string;
  triggerId: string;
  /** Whether this edit moved the trigger from someone else to the person saving. */
  nowRunsAsSaver: boolean;
}

/**
 * In-tx upsert. Caller must pre-validate via validateCalendarAgentTrigger.
 *
 * For recurring events (recurrenceRule non-null):
 *   - Upserts the single workflows row (stable workflowId preserves history).
 *   - Deletes all unfired future trigger rows (so recurrence-rule or time-of-day
 *     changes take effect cleanly).
 *   - Bulk-inserts occurrence rows for the next 180 days via
 *     bulkCreateOccurrenceTriggerRows (ON CONFLICT DO NOTHING = idempotent).
 *
 * For one-shot events (recurrenceRule null/absent):
 *   - Updates the waiting trigger row's triggerAt, or creates one if absent. Once the agent has
 *     run, only a start still to come gets a new row.
 *
 * An edit that changes what the run does also makes `scheduledById` the person it runs as (run-definition.ts), on
 * every row of the event, as a reassignment does: later rows take their person from the rows there are.
 */
export async function upsertCalendarTriggerWorkflowInTx(
  tx: Tx,
  params: UpsertCalendarTriggerWorkflowParams,
): Promise<CalendarTriggerWorkflowResult> {
  const triggerPrompt = params.agentTrigger.prompt?.trim() || DEFAULT_TRIGGER_PROMPT;
  const contextPageIds = params.agentTrigger.contextPageIds ?? [];

  const trigger = await lockEventTrigger(tx, params.calendarEventId);
  const existing = trigger?.rows ?? [];

  let workflowId: string;
  let runsAs: string | null = params.scheduledById;
  let nowRunsAsSaver = false;

  if (trigger) {
    workflowId = trigger.workflowId;
    // [D-OW-36] Editing the trigger of an owner-left workflow saves the edit but never switches it back
    // on: only an Owner or Admin's reassignment does.
    const current = trigger.workflow;
    const ownerLeft = Boolean(current?.ownerLeftAt);
    const definition = {
      agentPageId: params.agentTrigger.agentPageId,
      prompt: triggerPrompt,
      instructionPageId: params.agentTrigger.instructionPageId ?? null,
      contextPageIds,
    };
    // A scheduler whose account is gone is a missing person too, as the executor treats it.
    const takesOver = current !== null && existing[0].scheduledById !== null && editTakesOver(current, definition);
    if (!takesOver) runsAs = existing[0].scheduledById;
    nowRunsAsSaver = takesOver && existing[0].scheduledById !== params.scheduledById;
    await tx.update(workflows).set({
      ...definition,
      timezone: params.timezone,
      ...(takesOver ? { createdBy: params.scheduledById } : {}),
      ...(ownerLeft ? {} : { isEnabled: true }),
    }).where(eq(workflows.id, workflowId));
    if (takesOver) {
      await tx.update(calendarTriggers).set({ scheduledById: params.scheduledById }).where(eq(calendarTriggers.calendarEventId, params.calendarEventId));
    }
  } else {
    const [created] = await tx.insert(workflows).values({
      driveId: params.driveId,
      createdBy: params.scheduledById,
      name: `calendar-trigger-${params.calendarEventId}`,
      agentPageId: params.agentTrigger.agentPageId,
      prompt: triggerPrompt,
      instructionPageId: params.agentTrigger.instructionPageId ?? null,
      contextPageIds,
      triggerType: 'cron',
      timezone: params.timezone,
      isEnabled: true,
    }).returning({ id: workflows.id });
    workflowId = created.id;
  }

  if (params.recurrenceRule) {
    // Clean up unfired future occurrence rows before recreating — ensures that
    // recurrence-rule changes (e.g. weekly → daily) or time-of-day changes
    // take effect immediately rather than leaving stale rows in the queue.
    const now = new Date();
    await tx.delete(calendarTriggers).where(
      and(
        eq(calendarTriggers.calendarEventId, params.calendarEventId),
        gt(calendarTriggers.triggerAt, now),
        sql`NOT EXISTS (
          SELECT 1 FROM ${workflowRuns}
          WHERE ${workflowRuns.sourceTable} = 'calendarTriggers'
            AND ${workflowRuns.sourceId} = ${calendarTriggers.id}
        )`,
      ),
    );

    const horizon = new Date(now.getTime() + TRIGGER_HORIZON_DAYS * 86_400_000);
    const occurrences = expandOccurrences(
      params.recurrenceRule,
      params.triggerAt,
      now,
      horizon,
      params.recurrenceExceptions ?? [],
    );

    await bulkCreateOccurrenceTriggerRows(tx, {
      workflowId,
      calendarEventId: params.calendarEventId,
      driveId: params.driveId,
      scheduledById: runsAs,
      occurrences,
    });

    return { workflowId, triggerId: '', nowRunsAsSaver };
  }

  // One-shot path: clean up any leftover occurrence rows (from a previous
  // recurring configuration), then update or create the single trigger row.
  // Query for an *unfired* trigger row separately — `existing` may include
  // already-fired occurrence rows and we must not retarget historical data.
  if (existing.length > 0) {
    await wakeKeptSetup(tx, params.calendarEventId, params.triggerAt);
    const [pendingTrigger] = await tx
      .select({ id: calendarTriggers.id })
      .from(calendarTriggers)
      .where(
        and(
          eq(calendarTriggers.calendarEventId, params.calendarEventId),
          sql`NOT EXISTS (
            SELECT 1 FROM ${workflowRuns}
            WHERE ${workflowRuns.sourceTable} = 'calendarTriggers'
              AND ${workflowRuns.sourceId} = ${calendarTriggers.id}
          )`,
        ),
      );

    if (pendingTrigger) {
      // Delete every unfired row except the one we'll reuse.
      await tx.delete(calendarTriggers).where(
        and(
          eq(calendarTriggers.calendarEventId, params.calendarEventId),
          ne(calendarTriggers.id, pendingTrigger.id),
          sql`NOT EXISTS (
            SELECT 1 FROM ${workflowRuns}
            WHERE ${workflowRuns.sourceTable} = 'calendarTriggers'
              AND ${workflowRuns.sourceId} = ${calendarTriggers.id}
          )`,
        ),
      );
      await tx.update(calendarTriggers).set({
        triggerAt: params.triggerAt,
      }).where(eq(calendarTriggers.id, pendingTrigger.id));
      return { workflowId, triggerId: pendingTrigger.id, nowRunsAsSaver };
    }
    // Every row is done. A start that is over saves the setup and runs nothing again; a new one
    // gets its own row, under its own date: the event's undated row is already taken.
    if (params.triggerAt.getTime() <= Date.now()) return { workflowId, triggerId: existing[0].id, nowRunsAsSaver };
    const [again] = await tx.insert(calendarTriggers).values({
      workflowId,
      calendarEventId: params.calendarEventId,
      driveId: params.driveId,
      scheduledById: runsAs,
      triggerAt: params.triggerAt,
      occurrenceDate: params.triggerAt,
    }).onConflictDoNothing().returning({ id: calendarTriggers.id });
    return { workflowId, triggerId: again?.id ?? existing[0].id, nowRunsAsSaver };
  }

  const [created] = await tx.insert(calendarTriggers).values({
    workflowId,
    calendarEventId: params.calendarEventId,
    driveId: params.driveId,
    scheduledById: params.scheduledById,
    triggerAt: params.triggerAt,
  }).returning({ id: calendarTriggers.id });

  return { workflowId, triggerId: created.id, nowRunsAsSaver };
}

/**
 * Upsert an event's agent trigger (standalone, outside an existing transaction).
 *
 * Validation runs before the transaction so a bad agent or off-drive context
 * page doesn't briefly hold a row lock. Used by the standalone PUT /triggers
 * endpoint; PATCH event uses upsertCalendarTriggerWorkflowInTx instead so its
 * event update and trigger upsert commit atomically.
 */
export async function upsertCalendarTriggerWorkflow(
  database: typeof DbType,
  params: UpsertCalendarTriggerWorkflowParams & { canViewPage: CanViewPage; isAgentClosed: IsAgentClosed },
): Promise<CalendarTriggerWorkflowResult> {
  await validateCalendarAgentTrigger(database, {
    driveId: params.driveId,
    agentTrigger: params.agentTrigger,
    canViewPage: params.canViewPage,
    isAgentClosed: params.isAgentClosed,
    calendarEventId: params.calendarEventId,
  });

  return database.transaction((tx) => upsertCalendarTriggerWorkflowInTx(tx, params));
}

/**
 * Re-synchronise trigger rows when the event's timing or recurrence rule changes
 * but the caller did NOT explicitly supply a new agentTrigger payload.
 *
 * For recurring events: deletes unfired future rows and re-expands the series
 * from newBaseAt using the caller-supplied recurrenceRule, preserving the
 * existing workflowId so history stays linked.
 *
 * For one-shot events: re-aims the single pending trigger row to newBaseAt. An event that has
 * just stopped repeating keeps one of its waiting rows and loses the rest.
 *
 * No-op if the event has no trigger rows at all.
 */
export async function resyncCalendarTriggerTimings(
  tx: Tx,
  calendarEventId: string,
  newBaseAt: Date,
  effectiveRecurrenceRule: RecurrenceRule | null | undefined,
  exceptions: string[],
): Promise<void> {
  const trigger = await lockEventTrigger(tx, calendarEventId);
  if (!trigger) return;

  if (effectiveRecurrenceRule) {
    const [{ workflowId, driveId, scheduledById }] = trigger.rows;
    const now = new Date();
    await tx.delete(calendarTriggers).where(
      and(
        eq(calendarTriggers.calendarEventId, calendarEventId),
        gt(calendarTriggers.triggerAt, now),
        sql`NOT EXISTS (
          SELECT 1 FROM ${workflowRuns}
          WHERE ${workflowRuns.sourceTable} = 'calendarTriggers'
            AND ${workflowRuns.sourceId} = ${calendarTriggers.id}
        )`,
      ),
    );

    const horizon = new Date(now.getTime() + TRIGGER_HORIZON_DAYS * 86_400_000);
    const occurrences = expandOccurrences(
      effectiveRecurrenceRule,
      newBaseAt,
      now,
      horizon,
      exceptions,
    );

    await bulkCreateOccurrenceTriggerRows(tx, {
      workflowId,
      calendarEventId,
      driveId,
      scheduledById,
      occurrences,
    });
  } else {
    await wakeKeptSetup(tx, calendarEventId, newBaseAt);
    const waiting = await tx
      .select({
        id: calendarTriggers.id,
        occurrenceDate: calendarTriggers.occurrenceDate,
        workflowId: calendarTriggers.workflowId,
        driveId: calendarTriggers.driveId,
        scheduledById: calendarTriggers.scheduledById,
      })
      .from(calendarTriggers)
      .where(and(
        eq(calendarTriggers.calendarEventId, calendarEventId),
        sql`NOT EXISTS (
          SELECT 1 FROM ${workflowRuns}
          WHERE ${workflowRuns.sourceTable} = 'calendarTriggers'
            AND ${workflowRuns.sourceId} = ${calendarTriggers.id}
        )`,
      ))
      .orderBy(asc(calendarTriggers.triggerAt));

    // A series has one row per day. Once it no longer repeats, one row stays, or none when the
    // single day left is already over: moving a row there would run the agent at once.
    const isOver = newBaseAt.getTime() <= Date.now();
    const kept = waiting.find((row) => !isOver || row.occurrenceDate.getTime() === 0);
    const surplus = waiting.filter((row) => row !== kept).map((row) => row.id);
    if (surplus.length > 0) await tx.delete(calendarTriggers).where(inArray(calendarTriggers.id, surplus));
    if (kept) await tx.update(calendarTriggers).set({ triggerAt: newBaseAt }).where(eq(calendarTriggers.id, kept.id));

    // The rows are also where the event's agent setup is found. When none of them ran, one stays
    // with a cancelled run, so the setup is still there and nothing starts. It holds no day of the
    // series: a repeat rule put back later gets every day.
    const [config] = waiting;
    if (config && !kept) {
      const [ran] = await tx.select({ id: calendarTriggers.id }).from(calendarTriggers)
        .where(eq(calendarTriggers.calendarEventId, calendarEventId)).limit(1);
      if (!ran) {
        const [row] = await tx.insert(calendarTriggers).values({
          workflowId: config.workflowId, calendarEventId, driveId: config.driveId, scheduledById: config.scheduledById, triggerAt: newBaseAt,
        }).returning({ id: calendarTriggers.id });
        await tx.insert(workflowRuns).values({
          workflowId: config.workflowId, sourceTable: 'calendarTriggers', sourceId: row.id, triggerAt: newBaseAt,
          status: 'cancelled', endedAt: new Date(), error: ENDED_BEFORE_RUNNING,
        });
      }
    }
  }
}
