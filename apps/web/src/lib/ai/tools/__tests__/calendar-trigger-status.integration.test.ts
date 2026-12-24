/** The calendar read tools against a real Postgres: an agent trigger's status is its last run's (IMX-4.11). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows } from '@pagespace/db/schema/workflows';
import { factories } from '@pagespace/db/test/factories';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { ensureTestDb } from '@/test/ensure-test-db';
import { calendarReadTools } from '../calendar-read-tools';

let ownerId = '';
let driveId = '';
const AT = new Date('2026-05-04T09:00:00Z');

beforeAll(async () => {
  await ensureTestDb();
  ownerId = (await factories.createUser()).id;
  driveId = (await factories.createDrive(ownerId)).id;
});
afterAll(async () => {
  if (ownerId) await db.delete(users).where(eq(users.id, ownerId));
});

/** An event with an agent trigger, and its runs, oldest first. */
const triggered = async (runs: ('error' | 'success')[]) => {
  const [workflow] = await db.insert(workflows).values({ driveId, createdBy: ownerId, name: 'Brief', prompt: 'Write it' }).returning();
  const [event] = await db.insert(calendarEvents).values({
    driveId, createdById: ownerId, title: 'Brief', startAt: AT, endAt: new Date(AT.getTime() + 3_600_000), metadata: { isTrigger: true },
  }).returning();
  const [trigger] = await db.insert(calendarTriggers).values({
    workflowId: workflow.id, calendarEventId: event.id, driveId, scheduledById: ownerId, triggerAt: AT,
  }).returning();
  for (const [i, status] of runs.entries()) {
    await db.insert(workflowRuns).values({
      workflowId: workflow.id, sourceTable: 'calendarTriggers', sourceId: trigger.id, status, startedAt: new Date(AT.getTime() + i * 60_000),
    });
  }
  return event.id;
};

const DAY = 86_400_000;
const day = (n: number) => new Date(AT.getTime() + n * DAY);
const context = () => ({
  toolCallId: 'call', messages: [],
  experimental_context: { userId: ownerId, accessActor: credentialActor(ownerId, null), timezone: 'UTC' },
});

/** An event whose agent ran on `ran` days and still waits on `waiting` days; it repeats daily unless `once`. */
const repeating = async ({ ran, waiting, once = false, movedBy = 0 }: { ran: { on: number; status: 'error' | 'success' }[]; waiting: number[]; once?: boolean; movedBy?: number }) => {
  const [workflow] = await db.insert(workflows).values({ driveId, createdBy: ownerId, name: 'Daily', prompt: 'Write it' }).returning();
  const [event] = await db.insert(calendarEvents).values({
    driveId, createdById: ownerId, title: 'Daily', startAt: new Date(AT.getTime() + movedBy), endAt: new Date(AT.getTime() + movedBy + 3_600_000), metadata: { isTrigger: true },
    recurrenceRule: once ? null : { frequency: 'DAILY', interval: 1 },
  }).returning();
  const trigger = async (date: Date) => {
    const [row] = await db.insert(calendarTriggers).values({
      workflowId: workflow.id, calendarEventId: event.id, driveId, scheduledById: ownerId, triggerAt: date, occurrenceDate: date,
    }).returning();
    return row.id;
  };
  for (const { on, status } of ran) {
    await db.insert(workflowRuns).values({ workflowId: workflow.id, sourceTable: 'calendarTriggers', sourceId: await trigger(day(on)), status, startedAt: day(on) });
  }
  for (const on of waiting) await trigger(new Date(day(on).getTime() + movedBy));
  return event.id;
};

/** The status each listed day of an event reports, in order. */
const listed = async (eventId: string, from: number, to: number, view: 'user' | 'drive') => {
  const execute = calendarReadTools.list_calendar_events.execute;
  if (!execute) throw new Error('list_calendar_events cannot run');
  const result = await execute({
    startDate: new Date(day(from).getTime() - 3_600_000).toISOString(), endDate: new Date(day(to).getTime() + 7_200_000).toISOString(),
    context: view, ...(view === 'drive' ? { driveId } : {}),
  }, context());
  const { data } = JSON.parse(JSON.stringify(result)) as { data: { events: { id: string; scheduledWork?: { status: string } }[] } };
  return data.events.filter((e) => e.id === eventId).map((e) => e.scheduledWork?.status ?? 'none');
};

const statusOf = async (eventId: string) => {
  const execute = calendarReadTools.get_calendar_event.execute;
  if (!execute) throw new Error('get_calendar_event cannot run');
  const result = await execute({ eventId }, context());
  return JSON.stringify(result).match(/"status":"(pending|running|success|error|cancelled)"/)?.[1];
};

describe('calendar trigger status — real Postgres', () => {
  it.each([
    { runs: [], status: 'pending' },
    { runs: ['error', 'success'], status: 'success' },
    { runs: ['success', 'error'], status: 'error' },
  ] as const)('given runs $runs, should report $status', async ({ runs, status }) => {
    // Another trigger's run is never this one's.
    await triggered(['success']);
    expect(await statusOf(await triggered([...runs]))).toBe(status);
  });
  it('given a repeating event that ran and has a day still to come, should report the last run', async () => {
    expect(await statusOf(await repeating({ ran: [{ on: 0, status: 'success' }, { on: 1, status: 'error' }], waiting: [2, 3] }))).toBe('error');
  });

  it('given a repeating event that has not run yet, should report pending', async () => {
    expect(await statusOf(await repeating({ ran: [], waiting: [0, 1] }))).toBe('pending');
  });

  it('given a repeating event made single after it ran, should report the last run', async () => {
    const eventId = await repeating({ ran: [{ on: 0, status: 'success' }], waiting: [1], once: true });
    expect(await statusOf(eventId)).toBe('success');
    expect(await listed(eventId, 0, 1, 'drive')).toEqual(['success']);
  });

  it.each(['user', 'drive'] as const)('given a repeating event listed by %s, should give each day its own status', async (view) => {
    const eventId = await repeating({ ran: [{ on: 0, status: 'success' }, { on: 1, status: 'error' }], waiting: [2] });
    // Day 3 has no trigger of its own.
    expect(await listed(eventId, 0, 3, view)).toEqual(['success', 'error', 'pending', 'none']);
  });

  it('given a repeating event moved to another hour, should keep the status of the days that ran', async () => {
    const eventId = await repeating({ ran: [{ on: 0, status: 'success' }], waiting: [1], movedBy: 3_600_000 });
    expect(await listed(eventId, 0, 1, 'drive')).toEqual(['success', 'pending']);
  });
});
