/** Calendar readers against a real Postgres: an event names its page and drive only to a viewer who can open them. */
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { calendarEventDrives, calendarEvents, eventAttendees } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { conversations } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows } from '@pagespace/db/schema/workflows';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET as getEventDrives } from '../[eventId]/drives/route';
import { GET as getEvent } from '../[eventId]/route';
import { GET as listEvents } from '../route';

const START = '2027-01-10T00:00:00.000Z';
const END = '2027-01-12T00:00:00.000Z';

const seeded: string[] = [];
let owner: { id: string };
let member: { id: string };
let invitee: { id: string };
let driveId: string;
let eventId: string;

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});
beforeEach(async () => {
  [owner, member, invitee] = [await factories.createUser(), await factories.createUser(), await factories.createUser()];
  seeded.push(owner.id, member.id, invitee.id);
  driveId = (await factories.createDrive(owner.id, { name: 'Drive name' })).id;
  await factories.createDriveMember(driveId, member.id, { role: 'MEMBER', acceptedAt: new Date() });
  const page = await factories.createPage(driveId, { title: 'Private page', isPrivate: true });
  const [event] = await db.insert(calendarEvents).values({
    driveId, createdById: owner.id, pageId: page.id, title: 'Event', visibility: 'DRIVE', timezone: 'UTC',
    startAt: new Date('2027-01-11T09:00:00.000Z'), endAt: new Date('2027-01-11T10:00:00.000Z'), updatedAt: new Date(),
  }).returning();
  eventId = event.id;
  // Invited to the event, but not in the drive
  await db.insert(eventAttendees).values({ eventId, userId: invitee.id });
});

const requestAs = async (viewer: { id: string }, path: string) => {
  const token = await sessionService.createSession({ userId: viewer.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  return new NextRequest(`http://localhost${path}`, { headers: { cookie: `${COOKIE_CONFIG.session.name}=${token}` } });
};
const toolOptions = (viewer: { id: string }) => ({
  toolCallId: 'c',
  messages: [],
  experimental_context: { userId: viewer.id, accessActor: credentialActor(viewer.id, null) } as ToolExecutionContext,
});

/** Each reader's answer as text, so no field can carry a name unseen. */
const list = (query: string) => async (viewer: { id: string }) =>
  (await listEvents(await requestAs(viewer, `/api/calendar/events?startDate=${START}&endDate=${END}&${query}`))).text();
const listTool = (input: { context: 'user' } | { context: 'drive' }) => async (viewer: { id: string }) =>
  JSON.stringify(await pageSpaceTools.list_calendar_events.execute!(
    { startDate: START, endDate: END, includePersonal: true, ...input, ...(input.context === 'drive' ? { driveId } : {}) }, toolOptions(viewer)));

const READERS: Record<string, { read: (viewer: { id: string }) => Promise<string>; namesDrive: boolean }> = {
  'GET /api/calendar/events for a drive': { read: (viewer) => list(`context=drive&driveId=${driveId}`)(viewer), namesDrive: false },
  'GET /api/calendar/events for the user': { read: list('context=user'), namesDrive: true },
  'GET /api/calendar/events/[eventId]': {
    read: async (viewer) => (await getEvent(await requestAs(viewer, `/api/calendar/events/${eventId}`), { params: Promise.resolve({ eventId }) })).text(),
    namesDrive: true,
  },
  'list_calendar_events for a drive': { read: listTool({ context: 'drive' }), namesDrive: false },
  'list_calendar_events for the user': { read: listTool({ context: 'user' }), namesDrive: true },
  'get_calendar_event': {
    read: async (viewer) => JSON.stringify(await pageSpaceTools.get_calendar_event.execute!({ eventId }, toolOptions(viewer))),
    namesDrive: true,
  },
};

describe.each(Object.entries(READERS))('%s', (_name, { read, namesDrive }) => {
  it('should show a member the event without the page they cannot open', async () => {
    const answer = await read(member);
    expect(answer).toContain('"title":"Event"');
    expect(answer).not.toContain('Private page');
  });

  it('should show the drive owner the page', async () => {
    expect(await read(owner)).toContain('Private page');
  });

  it.runIf(namesDrive)('should name the drive to a member, and not to an attendee outside it', async () => {
    expect(await read(member)).toContain('Drive name');
    const answer = await read(invitee);
    expect(answer).toContain('"title":"Event"');
    expect(answer).not.toContain('Drive name');
  });
});

describe('the drives an event is in', () => {
  const READ_DRIVES: Record<string, (viewer: { id: string }) => Promise<string>> = {
    'GET /api/calendar/events/[eventId]/drives': async (viewer) =>
      (await getEventDrives(await requestAs(viewer, `/api/calendar/events/${eventId}/drives`), { params: Promise.resolve({ eventId }) })).text(),
    'list_event_drives': async (viewer) => JSON.stringify(await pageSpaceTools.list_event_drives.execute!({ eventId }, toolOptions(viewer))),
  };

  it.each(Object.entries(READ_DRIVES))('%s should name only drives the viewer can open', async (_name, read) => {
    const other = await factories.createDrive(owner.id, { name: 'Other drive' });
    await db.insert(calendarEventDrives).values({ eventId, driveId: other.id, sharedBy: owner.id });

    expect(await read(owner)).toMatch(/Drive name.*Other drive/s);
    expect(await read(member)).toContain('Drive name');
    expect(await read(member)).not.toContain('Other drive');
    expect(await read(invitee)).not.toMatch(/Drive name|Other drive/);
  });
});

describe('the drives a calendar tool names to an agent', () => {
  const askAs = (agentPageId: string, tool: 'list_calendar_events' | 'get_calendar_event' | 'list_event_drives', conversationId?: string) => {
    const options = toolOptions(owner);
    options.experimental_context.conversationId = conversationId;
    options.experimental_context.chatSource = { type: 'page', agentPageId };
    const answer = {
      list_calendar_events: () => pageSpaceTools.list_calendar_events.execute!({ startDate: START, endDate: END, context: 'user' }, options),
      get_calendar_event: () => pageSpaceTools.get_calendar_event.execute!({ eventId }, options),
      list_event_drives: () => pageSpaceTools.list_event_drives.execute!({ eventId }, options),
    };
    return answer[tool]().then((result: unknown) => JSON.stringify(result));
  };
  let agentDriveId: string;
  let agentPageId: string;

  // The owner is in both drives and the event is in both; the agent is only in its own.
  beforeEach(async () => {
    agentDriveId = (await factories.createDrive(owner.id, { name: 'Agent drive' })).id;
    agentPageId = (await factories.createPage(agentDriveId, { type: 'AI_CHAT' })).id;
    await db.insert(driveAgentMembers).values({ driveId: agentDriveId, agentPageId, role: 'MEMBER' });
    await db.insert(calendarEventDrives).values({ eventId, driveId: agentDriveId, sharedBy: owner.id });
  });

  it('list_event_drives should name only the page agent\'s own drives', async () => {
    const answer = await askAs(agentPageId, 'list_event_drives');
    expect(answer).toContain('Agent drive');
    expect(answer).not.toContain('Drive name');
  });

  const EVENT_TOOLS = ['list_calendar_events', 'get_calendar_event'] as const;
  it.each(EVENT_TOOLS)('%s should name the event\'s drive to a page agent only once it is a member', async (tool) => {
    const before = await askAs(agentPageId, tool);
    expect(before).toContain('"title":"Event"');
    expect(before).not.toContain('Drive name');

    await db.insert(driveAgentMembers).values({ driveId, agentPageId, role: 'MEMBER' });
    expect(await askAs(agentPageId, tool)).toContain('Drive name');
  });

  it.each([...EVENT_TOOLS, 'list_event_drives'] as const)('%s should name the user\'s drives to an agent with user-scoped access', async (tool) => {
    await db.update(pages).set({ userScopedAccess: true }).where(eq(pages.id, agentPageId));
    expect(await askAs(agentPageId, tool)).toContain('Drive name');
  });

  it.each([...EVENT_TOOLS, 'list_event_drives'] as const)('%s should name the owner\'s drives to their Imago agent', async (tool) => {
    await db.insert(userBuiltinAgents).values({ userId: owner.id, key: 'imago', pageId: agentPageId });
    const [chat] = await db.insert(conversations).values({ userId: owner.id, type: 'page', contextId: agentPageId }).returning();
    expect(await askAs(agentPageId, tool, chat.id)).toContain('Drive name');
  });
});

describe('the status of an event\'s agent trigger', () => {
  const TOOLS = Object.entries(READERS).filter(([name]) => !name.startsWith('GET'));
  let triggerId: string;

  beforeEach(async () => {
    const [workflow] = await db.insert(workflows).values({ driveId, createdBy: owner.id, name: 'Brief', prompt: 'Write it' }).returning();
    const triggerAt = new Date('2027-01-11T09:00:00.000Z');
    const [trigger] = await db.insert(calendarTriggers).values({ workflowId: workflow.id, calendarEventId: eventId, driveId, scheduledById: owner.id, triggerAt }).returning();
    triggerId = trigger.id;
    await db.insert(workflowRuns).values({ workflowId: workflow.id, sourceTable: 'calendarTriggers', sourceId: triggerId, status: 'error', startedAt: triggerAt });
    await db.update(calendarEvents).set({ metadata: { isTrigger: true } }).where(eq(calendarEvents.id, eventId));
  });

  it.each(TOOLS)('%s should give it with the linked page, and leave both out when the page is closed', async (_name, { read }) => {
    const scheduledWork = `"scheduledWork":{"triggerId":"${triggerId}","status":"error"}`;
    expect(await read(owner)).toContain(scheduledWork);

    const answer = await read(member);
    expect(answer).toContain('"title":"Event"');
    expect(answer).not.toMatch(/scheduledWork|Private page/);
    expect(answer).not.toContain(triggerId);
  });

  it.each(TOOLS)('%s should give it for an event with no linked page', async (_name, { read }) => {
    await db.update(calendarEvents).set({ pageId: null }).where(eq(calendarEvents.id, eventId));
    expect(await read(member)).toContain('"status":"error"');
  });

  it.each(TOOLS)('%s should give nothing of an event the caller cannot see', async (_name, { read }) => {
    await db.update(calendarEvents).set({ visibility: 'PRIVATE' }).where(eq(calendarEvents.id, eventId));
    const answer = await read(member);
    expect(answer).not.toMatch(/scheduledWork|"title":"Event"/);
    expect(answer).not.toContain(triggerId);
  });
});
