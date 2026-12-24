/** update_calendar_event against a real Postgres: an agent trigger's waiting runs follow the event (IMX-3.42). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, asc, eq, isNull } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows } from '@pagespace/db/schema/workflows';
import { factories } from '@pagespace/db/test/factories';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { ensureTestDb } from '@/test/ensure-test-db';
import { upsertCalendarTriggerWorkflowInTx } from '@/lib/workflows/calendar-trigger-helpers';
import { calendarWriteTools } from '../calendar-write-tools';

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Ten o'clock UTC, `n` days from today: day 0 may be over or still to come, so tests start at 1. */
const today = new Date(new Date().setUTCHours(10, 0, 0, 0)).getTime();
const day = (n: number, hours = 0) => new Date(today + n * DAY + hours * HOUR);

let ownerId = '';
let driveId = '';
let agentPageId = '';
beforeAll(async () => {
  await ensureTestDb();
  ownerId = (await factories.createUser()).id;
  driveId = (await factories.createDrive(ownerId)).id;
  agentPageId = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Writer' })).id;
});
afterAll(async () => {
  if (ownerId) await db.delete(users).where(eq(users.id, ownerId));
});

/** A daily event for `count` days from `first`: the agent ran on the `ran` days, and waits on the days still to come. */
const daily = async ({ first, count, ran = [] }: { first: number; count: number; ran?: number[] }) => {
  const [workflow] = await db.insert(workflows).values({ driveId, createdBy: ownerId, name: 'Daily', prompt: 'Write it' }).returning();
  const [event] = await db.insert(calendarEvents).values({
    driveId, createdById: ownerId, title: 'Daily', startAt: day(first), endAt: day(first, 1),
    recurrenceRule: { frequency: 'DAILY', interval: 1, count },
  }).returning();
  for (let n = first; n < first + count; n += 1) {
    if (n < 1 && !ran.includes(n)) continue;
    const [row] = await db.insert(calendarTriggers).values({
      workflowId: workflow.id, calendarEventId: event.id, driveId, scheduledById: ownerId, triggerAt: day(n), occurrenceDate: day(n),
    }).returning();
    if (ran.includes(n)) {
      await db.insert(workflowRuns).values({ workflowId: workflow.id, sourceTable: 'calendarTriggers', sourceId: row.id, status: 'success', startedAt: day(n) });
    }
  }
  return event.id;
};

const update = async (eventId: string, input: object) => {
  const execute = calendarWriteTools.update_calendar_event.execute;
  if (!execute) throw new Error('update_calendar_event cannot run');
  const result = await execute({ eventId, ...input }, {
    toolCallId: 'call', messages: [],
    experimental_context: { userId: ownerId, accessActor: credentialActor(ownerId, null), timezone: 'UTC' },
  });
  expect(result).toMatchObject({ success: true });
};

const runTimes = async (eventId: string) =>
  (await db.select({ at: calendarTriggers.triggerAt }).from(calendarTriggers)
    .where(eq(calendarTriggers.calendarEventId, eventId)).orderBy(asc(calendarTriggers.triggerAt))).map((row) => row.at.toISOString());
const at = (...dates: Date[]) => dates.map((date) => date.toISOString());

describe('update_calendar_event and the agent runs waiting on it — real Postgres', () => {
  it('given a repeating event moved to a later hour, should move each day’s run by that hour', async () => {
    const eventId = await daily({ first: 1, count: 3 });
    await update(eventId, { startAt: day(1, 2).toISOString(), endAt: day(1, 3).toISOString() });
    expect(await runTimes(eventId)).toEqual(at(day(1, 2), day(2, 2), day(3, 2)));
  });

  it('given a new repeat rule, should wait on the new days only', async () => {
    const eventId = await daily({ first: 1, count: 3 });
    await update(eventId, { recurrence: { frequency: 'WEEKLY', interval: 1, count: 2 } });
    expect(await runTimes(eventId)).toEqual(at(day(1), day(8)));
  });

  it('given an event that no longer repeats, should run once', async () => {
    const eventId = await daily({ first: 1, count: 3 });
    await update(eventId, { recurrence: null });
    expect(await runTimes(eventId)).toEqual(at(day(1)));
  });

  it('given an event that no longer repeats and whose first day is over, should keep what ran and run no more', async () => {
    const eventId = await daily({ first: -2, count: 6, ran: [-2, -1] });
    await update(eventId, { recurrence: null });
    expect(await runTimes(eventId)).toEqual(at(day(-2), day(-1)));
  });

  it('given an event that no longer repeats, its first day over and the agent never run, should keep the setup but not run', async () => {
    const eventId = await daily({ first: -2, count: 6 });
    await update(eventId, { recurrence: null });
    const rows = await db.select({ at: calendarTriggers.triggerAt, status: workflowRuns.status }).from(calendarTriggers)
      .leftJoin(workflowRuns, eq(workflowRuns.sourceId, calendarTriggers.id)).where(eq(calendarTriggers.calendarEventId, eventId));
    expect(rows).toEqual([{ at: day(-2), status: 'cancelled' }]);

    await update(eventId, { recurrence: { frequency: 'DAILY', interval: 1, count: 6 } });
    expect((await runTimes(eventId)).slice(-3)).toEqual(at(day(1), day(2), day(3)));
  });

  describe('once the last run is behind the event', () => {
    /** Saves the event's agent setup as the event dialog does with every save. */
    const saveSetup = (eventId: string, triggerAt: Date) => db.transaction((tx) => upsertCalendarTriggerWorkflowInTx(tx, {
      driveId, scheduledById: ownerId, calendarEventId: eventId, triggerAt, timezone: 'UTC',
      agentTrigger: { agentPageId, prompt: 'Write it again' }, recurrenceRule: null,
    }));
    /** When each run still waiting is due. */
    const waiting = async (eventId: string) =>
      (await db.select({ at: calendarTriggers.triggerAt }).from(calendarTriggers)
        .leftJoin(workflowRuns, eq(workflowRuns.sourceId, calendarTriggers.id))
        .where(and(eq(calendarTriggers.calendarEventId, eventId), isNull(workflowRuns.id)))).map((row) => row.at.toISOString());
    const neverRan = async () => {
      const eventId = await daily({ first: -2, count: 6 });
      await update(eventId, { recurrence: null });
      return eventId;
    };
    const ranOnce = async () => {
      const [workflow] = await db.insert(workflows).values({ driveId, createdBy: ownerId, name: 'Once', prompt: 'Write it' }).returning();
      const [event] = await db.insert(calendarEvents).values({ driveId, createdById: ownerId, title: 'Once', startAt: day(-2), endAt: day(-2, 1) }).returning();
      const [row] = await db.insert(calendarTriggers).values({
        workflowId: workflow.id, calendarEventId: event.id, driveId, scheduledById: ownerId, triggerAt: day(-2),
      }).returning();
      await db.insert(workflowRuns).values({ workflowId: workflow.id, sourceTable: 'calendarTriggers', sourceId: row.id, status: 'success', startedAt: day(-2) });
      return event.id;
    };

    it.each([
      { event: 'a series that never ran', make: neverRan },
      { event: 'a one-off that ran', make: ranOnce },
    ])('given $event, should save its setup, and run again only for a start still to come', async ({ make }) => {
      const eventId = await make();
      await saveSetup(eventId, day(-2));
      expect(await waiting(eventId)).toEqual([]);
      const [setup] = await db.select({ prompt: workflows.prompt }).from(workflows)
        .innerJoin(calendarTriggers, eq(calendarTriggers.workflowId, workflows.id)).where(eq(calendarTriggers.calendarEventId, eventId));
      expect(setup.prompt).toBe('Write it again');

      await saveSetup(eventId, day(2));
      expect(await waiting(eventId)).toEqual(at(day(2)));
      // Saved again, it still waits once.
      await saveSetup(eventId, day(2));
      expect(await waiting(eventId)).toEqual(at(day(2)));
    });

    it('given a series that never ran, moved to a day still to come, should run then', async () => {
      const eventId = await neverRan();
      await update(eventId, { startAt: day(2).toISOString(), endAt: day(2, 1).toISOString() });
      expect(await waiting(eventId)).toEqual(at(day(2)));
    });
  });

  it('given only a new title, should leave the runs alone', async () => {
    const eventId = await daily({ first: 1, count: 3 });
    await update(eventId, { title: 'Morning brief' });
    expect(await runTimes(eventId)).toEqual(at(day(1), day(2), day(3)));
  });
});
