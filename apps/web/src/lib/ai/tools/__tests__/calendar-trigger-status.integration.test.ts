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

const statusOf = async (eventId: string) => {
  const execute = calendarReadTools.get_calendar_event.execute;
  if (!execute) throw new Error('get_calendar_event cannot run');
  const result = await execute({ eventId }, {
    toolCallId: 'call', messages: [],
    experimental_context: { userId: ownerId, accessActor: credentialActor(ownerId, null), timezone: 'UTC' },
  });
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
});
