/** update_calendar_event against a real Postgres: an agent trigger's waiting runs follow the event (IMX-3.42). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { asc, eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows } from '@pagespace/db/schema/workflows';
import { factories } from '@pagespace/db/test/factories';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { ensureTestDb } from '@/test/ensure-test-db';
import { calendarWriteTools } from '../calendar-write-tools';

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Ten o'clock UTC, `n` days from today: day 0 may be over or still to come, so tests start at 1. */
const today = new Date(new Date().setUTCHours(10, 0, 0, 0)).getTime();
const day = (n: number, hours = 0) => new Date(today + n * DAY + hours * HOUR);

let ownerId = '';
let driveId = '';
beforeAll(async () => {
  await ensureTestDb();
  ownerId = (await factories.createUser()).id;
  driveId = (await factories.createDrive(ownerId)).id;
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

  it('given only a new title, should leave the runs alone', async () => {
    const eventId = await daily({ first: 1, count: 3 });
    await update(eventId, { title: 'Morning brief' });
    expect(await runTimes(eventId)).toEqual(at(day(1), day(2), day(3)));
  });
});
