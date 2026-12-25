/** The calendar tools against a real Postgres: a page agent works in its own drives, as far as its person may. */
import { createId } from '@paralleldrive/cuid2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { calendarEventDrives, calendarEvents, eventAttendees } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveAgentMembers, pagePermissions } from '@pagespace/db/schema/members';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { automationActor, credentialActor, HELD_DRIVES, inDrives } from '@pagespace/lib/permissions/access-actor';
import { getAgentContextDrives } from '@pagespace/lib/services/drive-agent-service';
import { ensureTestDb } from '@/test/ensure-test-db';
import { pageSpaceTools } from '../../core/ai-tools';
import type { ToolExecutionContext } from '../../core/types';

const HOUR = 3_600_000;
const START = new Date('2027-03-01T09:00:00.000Z');
/** An event in no drive, to create. */
const PERSONAL = { title: 'Made', startAt: START.toISOString(), endAt: new Date(START.getTime() + HOUR).toISOString() };
const RANGE = { startDate: '2027-03-01T00:00:00.000Z', endDate: '2027-03-02T00:00:00.000Z' };

const seeded = { users: [] as string[], drives: [] as string[], orgs: [] as string[] };
/** `person` is a member of `own` and `other`, which `host` owns. The agent is at home in `own`. */
let w: { host: string; person: string; guest: string; own: string; other: string; agent: string; conversationId?: string };

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.drives.length) await deleteDrives(inArray(drives.id, seeded.drives));
  if (seeded.orgs.length) {
    await db.delete(orgSubscriptions).where(inArray(orgSubscriptions.orgId, seeded.orgs));
    await db.delete(orgMembers).where(inArray(orgMembers.orgId, seeded.orgs));
    await db.delete(organizations).where(inArray(organizations.id, seeded.orgs));
  }
  if (seeded.users.length) await db.delete(users).where(inArray(users.id, seeded.users));
});

const drive = async (ownerId: string, name: string, members: string[] = [], overrides = {}) => {
  const { id } = await factories.createDrive(ownerId, { name, ...overrides });
  seeded.drives.push(id);
  for (const userId of members) await factories.createDriveMember(id, userId, { role: 'MEMBER', acceptedAt: new Date() });
  return id;
};
const event = async (driveId: string | null, title: string, values: Partial<typeof calendarEvents.$inferInsert> = {}) =>
  (await db.insert(calendarEvents).values({
    driveId, title, createdById: w.person, visibility: 'DRIVE', timezone: 'UTC', startAt: START, endAt: new Date(START.getTime() + HOUR), updatedAt: new Date(), ...values,
  }).returning())[0].id;
const attend = (eventId: string, userId = w.person) => db.insert(eventAttendees).values({ eventId, userId });
const joinDrive = (driveId: string, role: 'MEMBER' | 'ADMIN' = 'MEMBER') => db.insert(driveAgentMembers).values({ driveId, agentPageId: w.agent, role });

beforeEach(async () => {
  const [host, person, guest] = [(await factories.createUser()).id, (await factories.createUser()).id, (await factories.createUser()).id];
  seeded.users.push(host, person, guest);
  const own = await drive(host, 'Own drive', [person, guest]);
  const other = await drive(host, 'Other drive', [person, guest]);
  const agent = (await factories.createPage(own, { type: 'AI_CHAT', title: 'Planner' })).id;
  w = { host, person, guest, own, other, agent };
  await joinDrive(own);
});

type ToolName = Extract<keyof typeof pageSpaceTools, string>;

/** Any tool's answer, run for the person: by the agent unless `by` is the person alone. */
const run = async (tool: ToolName, input: object, by: 'agent' | 'person' = 'agent', limits: Partial<ToolExecutionContext> = {}) => {
  const execute = pageSpaceTools[tool].execute as (input: object, options: object) => Promise<unknown>;
  const context: ToolExecutionContext = {
    userId: w.person, accessActor: credentialActor(w.person, null), timezone: 'UTC', conversationId: w.conversationId,
    ...(by === 'agent' ? { chatSource: { type: 'page', agentPageId: w.agent } } : {}),
    ...limits,
  };
  const answer = await execute(input, { toolCallId: 'c', messages: [], experimental_context: context });
  return { answer: answer as { success: boolean; error?: string }, text: JSON.stringify(answer) };
};

/** Makes the agent the person's Imago, in a chat of theirs. */
const imago = async () => {
  await db.insert(userBuiltinAgents).values({ userId: w.person, key: 'imago', pageId: w.agent });
  const [chat] = await db.insert(conversations).values({ userId: w.person, type: 'page', contextId: w.agent }).returning();
  w.conversationId = chat.id;
};

const READS: Array<[string, (eventId: string) => Promise<string>]> = [
  ['list_calendar_events', async () => (await run('list_calendar_events', RANGE)).text],
  ['get_calendar_event', async (eventId) => (await run('get_calendar_event', { eventId })).text],
  ['list_event_drives', async (eventId) => (await run('list_event_drives', { eventId })).text],
];

/** Every write, on an event of the person's in `driveId`. */
const writes = (eventId: string, driveId: string): Array<[ToolName, object]> => [
  ['update_calendar_event', { eventId, title: 'Renamed' }],
  ['rsvp_calendar_event', { eventId, status: 'TENTATIVE' }],
  ['invite_calendar_attendees', { eventId, userIds: [w.guest] }],
  ['remove_calendar_attendee', { eventId, targetUserId: w.guest }],
  ['set_calendar_trigger', { calendarEventId: eventId, agentPageId: w.agent, prompt: 'Go' }],
  ['delete_calendar_trigger', { calendarEventId: eventId }],
  ['create_calendar_event', { title: 'Made', driveId, startAt: START.toISOString(), endAt: new Date(START.getTime() + HOUR).toISOString() }],
  ['delete_calendar_event', { eventId }],
];

describe('a page agent reading the calendar', () => {
  it.each(READS)('%s should not show an event of a drive it is not in, even one the person attends', async (_name, read) => {
    const eventId = await event(w.other, 'Elsewhere');
    await attend(eventId);
    expect(await read(eventId)).not.toMatch(new RegExp(`Elsewhere|Other drive|${w.other}`));
  });

  it('should answer an event and a drive it is not in as ones that do not exist', async () => {
    const eventId = await event(w.other, 'Elsewhere');
    for (const tool of ['get_calendar_event', 'list_event_drives'] as const) {
      expect((await run(tool, { eventId })).answer).toEqual((await run(tool, { eventId: 'missing' })).answer);
    }
    const slots = { ...RANGE, durationMinutes: 60 };
    for (const driveId of [w.other, 'missing']) {
      expect((await run('list_calendar_events', { ...RANGE, context: 'drive', driveId })).answer).toEqual({ success: false, error: 'Drive not found.' });
      expect((await run('check_calendar_availability', { ...slots, driveId })).answer).toEqual({ success: false, error: 'Drive not found.' });
    }
  });

  it('should show the events of its own drive', async () => {
    const eventId = await event(w.own, 'Here', { createdById: w.host });
    for (const [, read] of READS) expect(await read(eventId)).toContain('Own drive');
    expect((await run('list_calendar_events', { ...RANGE, context: 'drive', driveId: w.own })).text).toContain('Here');
  });

  it('should show the person\'s events in no drive, their own and those they are invited to', async () => {
    await event(null, 'Dentist');
    const invited = await event(null, 'Dinner', { createdById: w.host, visibility: 'ATTENDEES_ONLY' });
    await attend(invited);
    const { text } = await run('list_calendar_events', RANGE);
    expect(text).toContain('Dentist');
    expect(text).toContain('Dinner');
    expect((await run('get_calendar_event', { eventId: invited })).text).toContain('Dinner');
  });

  it('should show an event shared into its drive without naming the drive it comes from', async () => {
    const eventId = await event(w.other, 'Shared', { createdById: w.host });
    await db.insert(calendarEventDrives).values({ eventId, driveId: w.own, sharedBy: w.host });
    const answers = [
      (await run('list_calendar_events', RANGE)).text,
      (await run('list_calendar_events', { ...RANGE, context: 'drive', driveId: w.own })).text,
      (await run('get_calendar_event', { eventId })).text,
    ];
    for (const text of answers) {
      expect(text).toContain('Shared');
      expect(text).not.toMatch(new RegExp(`Other drive|${w.other}`));
    }
  });

  it('should need one drive that both it and the person are in', async () => {
    const apart = await drive(w.host, 'Apart drive');
    await joinDrive(apart);
    const eventId = await event(w.other, 'Between', { createdById: w.host });
    await db.insert(calendarEventDrives).values({ eventId, driveId: apart, sharedBy: w.host });
    expect((await run('list_calendar_events', RANGE)).text).not.toContain('Between');
    expect((await run('get_calendar_event', { eventId })).text).not.toMatch(/Between|Apart drive/);
  });

  it('should count only the events it can see as busy', async () => {
    await event(w.other, 'Elsewhere');
    const free = async () => (await run('check_calendar_availability', { ...RANGE, durationMinutes: 480 })).text;
    expect(await free()).toMatch(/"totalFreeSlots":1,"busyEventsCount":0/);
    await event(w.own, 'Here');
    expect(await free()).toMatch(/"totalFreeSlots":0,"busyEventsCount":1/);
  });

  it('should show a linked page only when both it and the person can open it', async () => {
    await db.update(driveAgentMembers).set({ role: 'ADMIN' }).where(eq(driveAgentMembers.agentPageId, w.agent));
    const closed = (await factories.createPage(w.own, { title: 'Closed notes', isPrivate: true })).id;
    const open = (await factories.createPage(w.own, { title: 'Open notes' })).id;
    await event(w.own, 'One', { pageId: closed });
    await event(w.own, 'Two', { pageId: open });
    const { text } = await run('list_calendar_events', RANGE);
    expect(text).toContain('Open notes');
    expect(text).not.toContain('Closed notes');
  });
});

describe('a page agent changing the calendar', () => {
  const rows = async (driveId: string) => ({
    events: await db.select().from(calendarEvents).where(eq(calendarEvents.driveId, driveId)),
    attendees: (await db.select({ row: eventAttendees }).from(eventAttendees).innerJoin(calendarEvents, eq(calendarEvents.id, eventAttendees.eventId))
      .where(eq(calendarEvents.driveId, driveId))).map(({ row }) => row),
    triggers: await db.select().from(calendarTriggers).where(eq(calendarTriggers.driveId, driveId)),
    shares: await db.select().from(calendarEventDrives).where(eq(calendarEventDrives.driveId, driveId)),
  });

  it('should change nothing in a drive it is not in, and say it is not found', async () => {
    const eventId = await event(w.other, 'Elsewhere');
    await attend(eventId);
    const before = await rows(w.other);
    const calls = [
      ...writes(eventId, w.other),
      ['share_event_with_drive', { eventId, driveId: w.own }],
      ['unshare_event_from_drive', { eventId, driveId: w.own }],
      ['set_calendar_trigger', { triggerAt: START.toISOString(), driveId: w.other, agentPageId: w.agent, prompt: 'Go' }],
    ] as ReturnType<typeof writes>;
    for (const [tool, input] of calls) {
      const { answer, text } = await run(tool, input);
      expect(answer.success, tool).toBe(false);
      expect(answer.error, tool).toMatch(/^(Event|Calendar event|Drive) not found\.$/);
      expect(text, tool).not.toMatch(/Elsewhere|Other drive/);
    }
    expect(await rows(w.other)).toEqual(before);
  });

  it('should not share an event of its own drive into one it is not in, or out of it', async () => {
    const eventId = await event(w.own, 'Here');
    expect((await run('share_event_with_drive', { eventId, driveId: w.other })).answer).toEqual({ success: false, error: 'Drive not found.' });
    await db.insert(calendarEventDrives).values({ eventId, driveId: w.other, sharedBy: w.person });
    expect((await run('unshare_event_from_drive', { eventId, driveId: w.other })).answer).toEqual({ success: false, error: 'Drive not found.' });
    expect((await rows(w.other)).shares).toHaveLength(1);
  });

  it('should do all of it in its own drive', async () => {
    const eventId = await event(w.own, 'Here');
    await attend(eventId);
    for (const [tool, input] of writes(eventId, w.own)) expect((await run(tool, input)).answer, tool).toMatchObject({ success: true });
  });

  it('should still change the person\'s event in no drive', async () => {
    const eventId = await event(null, 'Dentist');
    expect((await run('update_calendar_event', { eventId, title: 'Doctor' })).answer).toMatchObject({ success: true });
    expect((await run('delete_calendar_event', { eventId })).answer).toMatchObject({ success: true });
  });

  it('should not link a page it or the person cannot open', async () => {
    await db.update(driveAgentMembers).set({ role: 'ADMIN' }).where(eq(driveAgentMembers.agentPageId, w.agent));
    const eventId = await event(w.own, 'Here');
    const closed = (await factories.createPage(w.own, { isPrivate: true })).id;
    const elsewhere = (await factories.createPage(w.other)).id;
    for (const pageId of [closed, elsewhere]) {
      expect((await run('update_calendar_event', { eventId, pageId })).answer).toEqual({ success: false, error: 'Page not found.' });
    }
    const trigger = { calendarEventId: eventId, agentPageId: w.agent, instructionPageId: closed };
    expect((await run('set_calendar_trigger', trigger)).answer).toMatchObject({ success: false, error: 'Instruction page not found or not in the same drive' });
  });

  it('should manage the trigger on someone else\'s event only for a person who runs the drive', async () => {
    const eventId = await event(w.own, 'Theirs', { createdById: w.host });
    const set = async () => (await run('set_calendar_trigger', { calendarEventId: eventId, agentPageId: w.agent, prompt: 'Go' })).answer.success;
    expect(await set()).toBe(false);
    w = { ...w, person: w.host };
    await db.update(calendarEvents).set({ createdById: w.guest }).where(eq(calendarEvents.id, eventId));
    expect(await set()).toBe(true);
  });
});

describe('callers whose reach is the person\'s', () => {
  const CALLERS: Array<[string, 'agent' | 'person', () => Promise<unknown>]> = [
    ['the person', 'person', async () => undefined],
    ['their Imago agent', 'agent', imago],
    ['an agent with user-scoped access', 'agent', () => db.update(pages).set({ userScopedAccess: true }).where(eq(pages.id, w.agent))],
  ];

  it.each(CALLERS)('%s should read and change events in every drive of theirs', async (_name, by, become) => {
    await become();
    const eventId = await event(w.other, 'Elsewhere');
    await attend(eventId);
    for (const input of [RANGE, { ...RANGE, context: 'drive', driveId: w.other }]) {
      const { text } = await run('list_calendar_events', input, by);
      expect(text).toContain('Elsewhere');
      expect(text).toContain(`"driveId":"${w.other}"`);
    }
    expect((await run('get_calendar_event', { eventId }, by)).text).toContain('Other drive');
    expect((await run('update_calendar_event', { eventId, title: 'Renamed' }, by)).answer).toMatchObject({ success: true });
    expect((await run('delete_calendar_event', { eventId }, by)).answer).toMatchObject({ success: true });
  });
});

describe('an organization that turns agents from other drives off', () => {
  it('should close its drive to them in the calendar and in list_drives, and leave them their home', async () => {
    const orgId = createId();
    seeded.orgs.push(orgId);
    await db.insert(organizations).values({ id: orgId, name: 'Org', slug: `org-${orgId}`, ownerId: w.host });
    await db.insert(orgMembers).values([{ orgId, userId: w.host, role: 'OWNER' }, { orgId, userId: w.person, role: 'MEMBER' }]);
    await factories.createOrgSubscription(orgId, { status: 'active' });
    const orgDrive = await drive(w.host, 'Org drive', [], { orgId, orgVisibility: 'OPEN', drivePrompt: 'Org drive rules' });
    await joinDrive(orgDrive);
    await db.update(driveAgentMembers).set({ includeContext: true }).where(eq(driveAgentMembers.driveId, orgDrive));
    // An agent without a membership row still has its home drive.
    await db.delete(driveAgentMembers).where(and(eq(driveAgentMembers.agentPageId, w.agent), eq(driveAgentMembers.driveId, w.own)));
    const eventId = await event(orgDrive, 'Board', { createdById: w.host });
    const named = async () => [(await run('list_drives', {})).text, (await run('get_calendar_event', { eventId })).text, (await run('list_calendar_events', RANGE)).text, JSON.stringify(await getAgentContextDrives(w.agent))];

    for (const text of await named()) expect(text).toContain('Org drive');
    await db.update(organizations).set({ policies: { crossDriveAgents: false } }).where(eq(organizations.id, orgId));
    for (const text of await named()) expect(text).not.toMatch(/Org drive|Board/);
    expect((await run('list_drives', {})).text).toContain('Own drive');
  });
});

describe('someone else\'s Imago', () => {
  it('should have none of the events in no drive of the person who asks it', async () => {
    await db.insert(userBuiltinAgents).values({ userId: w.host, key: 'imago', pageId: w.agent });
    const eventId = await event(null, 'Dentist');
    expect((await run('list_calendar_events', RANGE)).text).not.toContain('Dentist');
    for (const tool of ['get_calendar_event', 'update_calendar_event', 'delete_calendar_event'] as const) {
      expect((await run(tool, { eventId, title: 'Doctor' })).answer, tool).toEqual({ success: false, error: 'Event not found.' });
    }
    expect((await run('create_calendar_event', PERSONAL)).answer.success).toBe(false);
  });
});

describe('a run limited to drives', () => {
  const slots = { ...RANGE, durationMinutes: 480 };
  const NOT_FOUND = /^(Event|Calendar event) not found\.$/;
  const confined = (...driveIds: string[]): Partial<ToolExecutionContext> => ({ accessActor: automationActor(w.person, 'workflow:test', inDrives(...driveIds)) });
  const key = (): Partial<ToolExecutionContext> => ({ mcpAllowedDriveIds: [w.own] });
  const LIMITS: Array<[string, () => Partial<ToolExecutionContext>, RegExp | null]> = [
    ['a drive-limited key', key, /^(This access is limited to drives and cannot (modify|reach) personal events\.|You do not have (permission to view|access to) this event\.)$/],
    ['a confined run', () => confined(w.own), NOT_FOUND],
    ['a normal session', () => ({}), null],
    ['an automation with every drive', () => ({ accessActor: automationActor(w.person, 'test', HELD_DRIVES) }), null],
  ];

  describe.each(LIMITS)('%s', (_name, limits, refusal) => {
    it.each(['agent', 'person'] as const)(`should${refusal ? ' not' : ''} open or change the person's event in no drive (as %s)`, async (by) => {
      const eventId = await event(null, 'Dentist');
      const trigger = { calendarEventId: eventId, agentPageId: w.agent, prompt: 'Go' };
      const sharing = { eventId, driveId: w.own };
      const calls: Array<[ToolName, object]> = [
        ['get_calendar_event', { eventId }],
        ['list_event_drives', { eventId }],
        ['update_calendar_event', { eventId, title: 'Doctor' }],
        ...(refusal ? [
          ['invite_calendar_attendees', { eventId, userIds: [w.guest] }],
          ['share_event_with_drive', sharing],
          ['unshare_event_from_drive', sharing],
        ] as Array<[ToolName, object]> : []),
        ['delete_calendar_trigger', trigger],
        ['delete_calendar_event', { eventId }],
      ];
      // An event in no drive cannot carry a trigger: only a caller it is open to is told so.
      expect((await run('set_calendar_trigger', trigger, by, limits())).answer.error).toMatch(refusal ? NOT_FOUND : /has no drive/);
      for (const [tool, input] of calls) {
        const { answer, text } = await run(tool, input, by, limits());
        expect(answer.success, tool).toBe(!refusal);
        if (!refusal) continue;
        expect(answer.error, tool).toMatch(tool === 'delete_calendar_trigger' ? NOT_FOUND : refusal);
        expect(text, tool).not.toContain('Dentist');
      }
      const [row] = await db.select().from(calendarEvents).where(eq(calendarEvents.id, eventId));
      expect(row).toMatchObject(refusal ? { title: 'Dentist', isTrashed: false } : { title: 'Doctor', isTrashed: true });
    });
  });

  it('should keep the person\'s events from a confined run in lists, free time and RSVP, and leave a key its own', async () => {
    const eventId = await event(null, 'Dentist');
    await attend(eventId);
    const answers = async (limits: Partial<ToolExecutionContext>) => {
      const list = (await run('list_calendar_events', RANGE, 'person', limits)).text;
      const free = (await run('check_calendar_availability', slots, 'person', limits)).text;
      return {
        listed: list.includes('Dentist'),
        included: list.includes('"includePersonal":true'),
        busy: free.includes('"busyEventsCount":1'),
        noted: [list, free].map((text) => text.includes('Personal events are not included.')),
        rsvp: (await run('rsvp_calendar_event', { eventId, status: 'TENTATIVE' }, 'person', limits)).answer.success,
      };
    };
    const open = { listed: true, included: true, busy: true, noted: [false, false], rsvp: true };
    expect(await answers(confined(w.own))).toEqual({ listed: false, included: false, busy: false, noted: [true, true], rsvp: false });
    expect(await answers(key())).toEqual(open);
    expect(await answers({})).toEqual(open);
  });

  it('should create an event in a drive only, and leave a key the person\'s own calendar', async () => {
    expect((await run('create_calendar_event', PERSONAL, 'agent', confined(w.own))).answer).toEqual({ success: false, error: expect.stringContaining('Pass a driveId') });
    expect((await run('create_calendar_event', { ...PERSONAL, driveId: w.own }, 'agent', confined(w.own))).answer.success).toBe(true);
    expect((await run('create_calendar_event', PERSONAL, 'agent', key())).answer.success).toBe(true);
  });

  it.each([['a confined run', () => confined(w.own)], ['a drive-limited key', key]])('should keep RSVP, attendees and the count of busy events of another drive from %s', async (_name, limits) => {
    await joinDrive(w.other);
    const eventId = await event(w.other, 'Elsewhere');
    await attend(eventId);
    await attend(eventId, w.guest);
    const calls: Array<[ToolName, object]> = [
      ['rsvp_calendar_event', { eventId, status: 'DECLINED' }],
      ['remove_calendar_attendee', { eventId, targetUserId: w.guest }],
      ['remove_calendar_attendee', { eventId }],
    ];
    for (const [tool, input] of calls) {
      const { answer, text } = await run(tool, input, 'agent', limits());
      expect(answer.success, tool).toBe(false);
      expect(text, tool).not.toContain('Elsewhere');
    }
    expect((await run('check_calendar_availability', slots, 'agent', limits())).text).toContain('"busyEventsCount":0');
    const attendees = await db.select().from(eventAttendees).where(eq(eventAttendees.eventId, eventId));
    expect(attendees.map(({ status }) => status)).toEqual(['PENDING', 'PENDING']);
    for (const [tool, input] of calls) expect((await run(tool, input)).answer.success, tool).toBe(true);
  });

  describe('by a key, with an event of another drive that is shared', () => {
    /** An event of `other`, shared into `own`, that the person made and attends with the guest. */
    const shared = async () => {
      const eventId = await event(w.other, 'Shared');
      await db.insert(calendarEventDrives).values({ eventId, driveId: w.own, sharedBy: w.host });
      await attend(eventId);
      await attend(eventId, w.guest);
      return eventId;
    };
    const attendees = async (eventId: string) => Object.fromEntries(
      (await db.select().from(eventAttendees).where(eq(eventAttendees.eventId, eventId))).map(({ userId, status }) => [userId, status]));
    const rsvp = (eventId: string, by: 'agent' | 'person', limits: Partial<ToolExecutionContext>) => run('rsvp_calendar_event', { eventId, status: 'DECLINED' }, by, limits);
    const remove = (eventId: string, targetUserId: string | undefined, by: 'agent' | 'person', limits: Partial<ToolExecutionContext>) =>
      run('remove_calendar_attendee', { eventId, targetUserId }, by, limits);
    const REFUSED = { success: false, error: 'This token does not have access to this event’s drive.' };

    it.each([['left out', () => undefined], ['their own id', () => w.person]])('should let the person answer and leave through the drive it is shared into (target %s), and remove nobody else', async (_name, target) => {
      const eventId = await shared();
      expect((await rsvp(eventId, 'person', key())).answer.success).toBe(true);
      expect((await remove(eventId, w.guest, 'person', key())).answer).toEqual(REFUSED);
      expect(await attendees(eventId)).toEqual({ [w.person]: 'DECLINED', [w.guest]: 'PENDING' });
      expect((await remove(eventId, target(), 'person', key())).answer.success).toBe(true);
      expect(await attendees(eventId)).toEqual({ [w.guest]: 'PENDING' });
    });

    it('should do neither for a key limited to neither drive', async () => {
      const eventId = await shared();
      const limits = { mcpAllowedDriveIds: [await drive(w.host, 'Third drive', [w.person])] };
      expect((await rsvp(eventId, 'person', limits)).answer).toEqual(REFUSED);
      for (const target of [undefined, w.person, w.guest]) expect((await remove(eventId, target, 'person', limits)).answer).toEqual(REFUSED);
      expect(await attendees(eventId)).toEqual({ [w.person]: 'PENDING', [w.guest]: 'PENDING' });
    });

    it('should still need a page agent to be in the event\'s home drive', async () => {
      const eventId = await shared();
      const missing = { success: false, error: 'Event not found.' };
      expect((await rsvp(eventId, 'agent', key())).answer).toEqual(missing);
      expect((await remove(eventId, undefined, 'agent', key())).answer).toEqual(missing);
      await joinDrive(w.other);
      expect((await rsvp(eventId, 'agent', key())).answer.success).toBe(true);
      expect((await remove(eventId, undefined, 'agent', key())).answer.success).toBe(true);
    });
  });

  describe('started by an event', () => {
    const started = (eventId: string) => ({ ...confined(w.other, w.own), triggeredByEventId: eventId });

    it('should let an agent from another drive read that event and change its details, and no other event', async () => {
      const own = await event(w.other, 'Starts the run');
      const sibling = await event(w.other, 'Another');
      await attend(own, w.guest);
      const call = async (tool: ToolName, input: object) => (await run(tool, input, 'agent', started(own))).answer.success;

      expect(await call('get_calendar_event', { eventId: own })).toBe(true);
      expect(await call('update_calendar_event', { eventId: own, title: 'Started', description: 'Done', location: 'Here', startAt: '2027-03-01T08:00:00.000Z' })).toBe(true);
      expect(await call('update_calendar_event', { eventId: own, title: 'Hidden', visibility: 'PRIVATE' })).toBe(false);
      expect(await call('update_calendar_event', { eventId: own, title: 'Hidden', agentTrigger: null })).toBe(false);
      expect(await call('delete_calendar_event', { eventId: own })).toBe(false);
      expect(await call('invite_calendar_attendees', { eventId: own, userIds: [w.guest] })).toBe(false);
      expect(await call('get_calendar_event', { eventId: sibling })).toBe(false);
      expect(await call('update_calendar_event', { eventId: sibling, description: 'Done' })).toBe(false);
      const [row] = await db.select().from(calendarEvents).where(eq(calendarEvents.id, own));
      expect(row).toMatchObject({ title: 'Started', visibility: 'DRIVE', isTrashed: false });
    });

    it('should leave an agent of the event\'s drive its usual rights', async () => {
      await joinDrive(w.other);
      const own = await event(w.other, 'Starts the run');
      for (const input of [{ visibility: 'PRIVATE' }, { agentTrigger: null }]) {
        expect((await run('update_calendar_event', { eventId: own, ...input }, 'agent', started(own))).answer).toMatchObject({ success: true });
      }
      expect((await run('delete_calendar_event', { eventId: own }, 'agent', started(own))).answer).toMatchObject({ success: true });
    });
  });

  describe('of an agent in a Home', () => {
    const agentIn = async (ownerId: string, overrides: object = { kind: 'HOME' }) => {
      const home = await drive(ownerId, 'Home', [], overrides);
      w.agent = (await factories.createPage(home, { type: 'AI_CHAT', title: 'Briefing' })).id;
      return home;
    };
    const share = (userId: string, expiresAt: Date | null = null, allows: object = { canView: true }) =>
      db.insert(pagePermissions).values({ pageId: w.agent, userId, expiresAt, ...allows });
    /** What the run does with the person's event in no drive. */
    const reach = async (limits: Partial<ToolExecutionContext>) => {
      const eventId = await event(null, 'Dentist');
      await attend(eventId);
      const ok = async (tool: ToolName, input: object) => (await run(tool, input, 'agent', limits)).answer.success;
      return {
        list: (await run('list_calendar_events', RANGE, 'agent', limits)).text.includes('Dentist'),
        busy: (await run('check_calendar_availability', slots, 'agent', limits)).text.includes('"busyEventsCount":1'),
        get: await ok('get_calendar_event', { eventId }),
        rsvp: await ok('rsvp_calendar_event', { eventId, status: 'TENTATIVE' }),
        update: await ok('update_calendar_event', { eventId, title: 'Doctor' }),
        untrigger: await ok('delete_calendar_trigger', { calendarEventId: eventId }),
        remove: await ok('delete_calendar_event', { eventId }),
        create: await ok('create_calendar_event', PERSONAL),
      };
    };
    const all = (value: boolean) => ({ list: value, busy: value, get: value, rsvp: value, update: value, untrigger: value, remove: value, create: value });

    const OPEN: Array<[string, () => Promise<unknown>]> = [
      ['an agent', async () => undefined],
      ['their Imago', imago],
      ['an agent whose only other grant has ended', () => share(w.guest, new Date(Date.now() - HOUR))],
      ['an agent with a grant of their own', () => share(w.person)],
      ['an agent whose only other grant lets nobody in', () => share(w.guest, null, { canView: false })],
    ];
    it.each(OPEN)('should have the person\'s events for %s in their Home', async (_name, become) => {
      const home = await agentIn(w.person);
      await become();
      expect(await reach(confined(home))).toEqual(all(true));
    });

    const CLOSED: Array<[string, () => Promise<Partial<ToolExecutionContext>>]> = [
      ['that also works in another drive', async () => confined(w.other, await agentIn(w.person))],
      ['in another person\'s Home', async () => confined(await agentIn(w.host))],
      ['in a drive that is only named Home', async () => confined(await agentIn(w.person, {}))],
      ['that someone else holds a grant on', async () => {
        const home = await agentIn(w.person);
        await share(w.guest);
        return confined(home);
      }],
      ...['canEdit', 'canShare', 'canDelete'].map((flag): [string, () => Promise<Partial<ToolExecutionContext>>] => [`that someone else holds only ${flag} on`, async () => {
        const home = await agentIn(w.person);
        await share(w.guest, null, { canView: false, [flag]: true });
        return confined(home);
      }]),
      ['consulted by an agent of another drive', async () => {
        const asking = w.agent;
        const home = await agentIn(w.person);
        const consulted = { currentAgentId: w.agent, agentCallDepth: 1 };
        w.agent = asking;
        return { ...confined(home), ...consulted };
      }],
    ];
    it.each(CLOSED)('should not have them for an agent %s', async (_name, limits) => {
      expect(await reach(await limits())).toEqual(all(false));
    });

    it('should still be limited by a key', async () => {
      const home = await agentIn(w.person);
      expect(await reach({ ...confined(home), mcpAllowedDriveIds: [home] })).toEqual({ ...all(false), list: true, busy: true, rsvp: true, create: true });
    });
  });
});
