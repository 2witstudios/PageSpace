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
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { factories } from '@pagespace/db/test/factories';
import { automationActor, credentialActor, HELD_DRIVES, inDrives } from '@pagespace/lib/permissions/access-actor';
import { ensureTestDb } from '@/test/ensure-test-db';
import { pageSpaceTools } from '../../core/ai-tools';
import type { ToolExecutionContext } from '../../core/types';

const HOUR = 3_600_000;
const START = new Date('2027-03-01T09:00:00.000Z');
const RANGE = { startDate: '2027-03-01T00:00:00.000Z', endDate: '2027-03-02T00:00:00.000Z' };

const seeded = { users: [] as string[], drives: [] as string[], orgs: [] as string[] };
/** `person` is a member of `own` and `other`, which `host` owns. The agent is at home in `own`. */
let w: { host: string; person: string; guest: string; own: string; other: string; agent: string; conversationId?: string };

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.drives.length) await db.delete(drives).where(inArray(drives.id, seeded.drives));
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
    const orgDrive = await drive(w.host, 'Org drive', [], { orgId, orgVisibility: 'OPEN' });
    await joinDrive(orgDrive);
    // An agent without a membership row still has its home drive.
    await db.delete(driveAgentMembers).where(and(eq(driveAgentMembers.agentPageId, w.agent), eq(driveAgentMembers.driveId, w.own)));
    const eventId = await event(orgDrive, 'Board', { createdById: w.host });
    const named = async () => [(await run('list_drives', {})).text, (await run('get_calendar_event', { eventId })).text, (await run('list_calendar_events', RANGE)).text];

    for (const text of await named()) expect(text).toContain('Org drive');
    await db.update(organizations).set({ policies: { crossDriveAgents: false } }).where(eq(organizations.id, orgId));
    for (const text of await named()) expect(text).not.toMatch(/Org drive|Board/);
    expect((await run('list_drives', {})).text).toContain('Own drive');
  });
});

describe('a run limited to drives', () => {
  const slots = { ...RANGE, durationMinutes: 480 };
  const confined = (triggeredByEventId?: string): Partial<ToolExecutionContext> =>
    ({ accessActor: automationActor(w.person, 'workflow:test', inDrives(w.own)), triggeredByEventId });
  const LIMITS: Array<[string, () => Partial<ToolExecutionContext>, boolean]> = [
    ['a drive-limited key', () => ({ mcpAllowedDriveIds: [w.own] }), true],
    ['a confined run', confined, true],
    ['a normal session', () => ({}), false],
    ['an automation with every drive', () => ({ accessActor: automationActor(w.person, 'test', HELD_DRIVES) }), false],
  ];

  describe.each(LIMITS)('%s', (_name, limits, refused) => {
    it.each(['agent', 'person'] as const)(`should${refused ? ' not' : ''} open or change the person's event in no drive (as %s)`, async (by) => {
      const eventId = await event(null, 'Dentist');
      const calls: Array<[ToolName, object]> = [
        ['get_calendar_event', { eventId }],
        ['list_event_drives', { eventId }],
        ['update_calendar_event', { eventId, title: 'Doctor' }],
        ['delete_calendar_event', { eventId }],
      ];
      for (const [tool, input] of calls) {
        const { answer, text } = await run(tool, input, by, limits());
        expect(answer.success, tool).toBe(!refused);
        if (refused) expect(text, tool).not.toContain('Dentist');
      }
      for (const [tool, input] of [
        ['invite_calendar_attendees', { eventId, userIds: [w.guest] }],
        ['share_event_with_drive', { eventId, driveId: w.own }],
        ['unshare_event_from_drive', { eventId, driveId: w.own }],
      ] as Array<[ToolName, object]>) {
        if (refused) expect((await run(tool, input, by, limits())).answer.success, tool).toBe(false);
      }
      const [row] = await db.select().from(calendarEvents).where(eq(calendarEvents.id, eventId));
      expect(row).toMatchObject(refused ? { title: 'Dentist', isTrashed: false } : { title: 'Doctor', isTrashed: true });
    });
  });

  it('should keep the person\'s events from a confined run in lists, free time and RSVP, and leave a key its own', async () => {
    const eventId = await event(null, 'Dentist');
    await attend(eventId);
    const key = { mcpAllowedDriveIds: [w.own] };
    const answers = async (limits: Partial<ToolExecutionContext>) => ({
      listed: (await run('list_calendar_events', RANGE, 'person', limits)).text.includes('Dentist'),
      busy: (await run('check_calendar_availability', slots, 'person', limits)).text.includes('"busyEventsCount":1'),
      rsvp: (await run('rsvp_calendar_event', { eventId, status: 'TENTATIVE' }, 'person', limits)).answer.success,
    });
    expect(await answers(confined())).toEqual({ listed: false, busy: false, rsvp: false });
    expect(await answers(key)).toEqual({ listed: true, busy: true, rsvp: true });
    expect(await answers({})).toEqual({ listed: true, busy: true, rsvp: true });
  });

  it('should read and update the event that started it, and only that one, for an agent from another drive', async () => {
    const own = await event(w.other, 'Starts the run');
    const sibling = await event(w.other, 'Another');
    const limits = { accessActor: automationActor(w.person, 'workflow:calendarTriggers', inDrives(w.other, w.own)), triggeredByEventId: own };
    const call = async (tool: ToolName, input: object) => (await run(tool, input, 'agent', limits)).answer.success;

    expect(await call('get_calendar_event', { eventId: own })).toBe(true);
    expect(await call('update_calendar_event', { eventId: own, description: 'Done' })).toBe(true);
    expect(await call('delete_calendar_event', { eventId: own })).toBe(false);
    expect(await call('invite_calendar_attendees', { eventId: own, userIds: [w.guest] })).toBe(false);
    expect(await call('get_calendar_event', { eventId: sibling })).toBe(false);
    expect(await call('update_calendar_event', { eventId: sibling, description: 'Done' })).toBe(false);
  });

  it('should read and update the event that started it when that one is in no drive', async () => {
    const own = await event(null, 'Starts the run');
    await attend(own);
    const call = async (tool: ToolName, input: object) => (await run(tool, input, 'agent', confined(own))).answer.success;
    expect(await call('get_calendar_event', { eventId: own })).toBe(true);
    expect(await call('update_calendar_event', { eventId: own, description: 'Done' })).toBe(true);
    expect(await call('rsvp_calendar_event', { eventId: own, status: 'TENTATIVE' })).toBe(false);
    expect(await call('delete_calendar_event', { eventId: own })).toBe(false);
  });

  describe('of an agent in a Home', () => {
    const home = (ownerId: string) => drive(ownerId, 'Home', [], { kind: 'HOME' });
    const agentIn = async (driveId: string) => {
      w.agent = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Briefing' })).id;
    };
    /** What a scheduled run of a workflow in `driveId` does with the person's event in no drive. */
    const reach = async (driveId: string, limits: Partial<ToolExecutionContext> = {}) => {
      const eventId = await event(null, 'Dentist');
      await attend(eventId);
      const scheduled = { accessActor: automationActor(w.person, 'workflow:test', inDrives(driveId, w.own)), ...limits };
      const ok = async (tool: ToolName, input: object) => (await run(tool, input, 'agent', scheduled)).answer.success;
      const listed = (await run('list_calendar_events', RANGE, 'agent', scheduled)).text.includes('Dentist');
      const busy = (await run('check_calendar_availability', slots, 'agent', scheduled)).text.includes('"busyEventsCount":1');
      return {
        listed, busy,
        get: await ok('get_calendar_event', { eventId }),
        rsvp: await ok('rsvp_calendar_event', { eventId, status: 'TENTATIVE' }),
        update: await ok('update_calendar_event', { eventId, title: 'Doctor' }),
        invite: await ok('invite_calendar_attendees', { eventId, userIds: [w.guest] }),
        uninvite: await ok('remove_calendar_attendee', { eventId, targetUserId: w.guest }),
        remove: await ok('delete_calendar_event', { eventId }),
        create: await ok('create_calendar_event', { title: 'Made', startAt: START.toISOString(), endAt: new Date(START.getTime() + HOUR).toISOString() }),
      };
    };
    const all = (value: boolean) => ({ listed: value, busy: value, get: value, rsvp: value, update: value, invite: value, uninvite: value, remove: value });

    it.each([['their Imago', imago], ['a page agent', async () => undefined]])('should have the person\'s events in a scheduled run of %s in their Home', async (_name, become) => {
      const own = await home(w.person);
      await agentIn(own);
      await become();
      expect(await reach(own)).toEqual({ ...all(true), create: true });
    });

    it('should not have them for an agent of a shared drive in a workflow in the person\'s Home', async () => {
      expect(await reach(await home(w.person))).toEqual({ ...all(false), create: true });
    });

    it('should not have them for an agent in another person\'s Home', async () => {
      const theirs = await home(w.host);
      await agentIn(theirs);
      expect(await reach(theirs)).toEqual({ ...all(false), create: true });
    });

    it('should still be limited by a key', async () => {
      const own = await home(w.person);
      await agentIn(own);
      expect(await reach(own, { mcpAllowedDriveIds: [own] })).toMatchObject({ listed: true, busy: true, rsvp: true, get: false, update: false, invite: false, remove: false });
    });
  });
});
