import { describe, it, expect, vi, beforeEach } from 'vitest';
import { assert } from '@/test/riteway';

// Mock database and dependencies
// Org sign-in policy (SEC-2/3) admits every actor here; tests that exercise a refusal override it.
vi.mock('@pagespace/lib/permissions/actor-authentication', () => ({
  checkActorResourceAuthentication: vi.fn(async () => ({ allowed: true })),
  checkActorDriveAuthentication: vi.fn(async () => ({ allowed: true })),
  filterDrivesForActor: vi.fn(async (_actor: unknown, ids: readonly string[]) => new Set(ids)),
  filterResourcesForActor: vi.fn(async (_actor: unknown, ids: readonly string[]) => new Set(ids)),
  explainOrgAuthenticationDenial: vi.fn(async () => null),
}));
vi.mock('@pagespace/db/db', () => ({
  db: {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    query: {
      calendarEvents: { findFirst: vi.fn(), findMany: vi.fn() },
      eventAttendees: { findFirst: vi.fn() },
    },
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  or: vi.fn(),
  gte: vi.fn(),
  lte: vi.fn(),
  inArray: vi.fn(),
  isNull: vi.fn(),
  isNotNull: vi.fn(),
  desc: vi.fn(),
  not: vi.fn(),
}));
vi.mock('@pagespace/db/schema/calendar', () => ({
  calendarEvents: {
    id: 'id',
    driveId: 'driveId',
    createdById: 'createdById',
    visibility: 'visibility',
    isTrashed: 'isTrashed',
    startAt: 'startAt',
    endAt: 'endAt',
    recurrenceRule: 'recurrenceRule',
    recurrenceExceptions: 'recurrenceExceptions',
  },
  calendarEventDrives: {
    eventId: 'eventId',
    driveId: 'driveId',
  },
  eventAttendees: {
    id: 'id',
    eventId: 'eventId',
    userId: 'userId',
    status: 'status',
  },
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  isUserDriveMember: vi.fn(),
  getDriveIdsForUser: vi.fn(),
}));

vi.mock('@pagespace/lib/services/calendar-event-drive-service', () => ({
  isUserMemberOfAnyEventDrive: vi.fn(),
  listEventDrives: vi.fn().mockResolvedValue([]),
  getAllDriveIdsForEvent: vi.fn().mockResolvedValue(['drive-1']),
}));

// POL-8 / BYOK: a drive's org policies. Default: no org; a test names the org drive.
const mockGetDrivePolicies = vi.hoisted(() => vi.fn(async (_driveId: string) => null as null | { orgId: string; policies: Record<string, never> }));
vi.mock('@pagespace/lib/organizations/policy-reader', () => ({ getDrivePolicies: mockGetDrivePolicies }));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    ai: {
      child: vi.fn(() => ({
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      })),
    },
  },
  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));

vi.mock('@/lib/logging/mask', () => ({
  maskIdentifier: vi.fn((id) => `***${id?.slice(-4) || ''}`),
}));

import { calendarReadTools } from '../calendar-read-tools';
import { db } from '@pagespace/db/db';
import { isUserDriveMember, getDriveIdsForUser } from '@pagespace/lib/permissions/permissions';
import { isUserMemberOfAnyEventDrive } from '@pagespace/lib/services/calendar-event-drive-service';
import type { ToolExecutionContext } from '../../core/types';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const mockDb = vi.mocked(db);
const mockIsUserDriveMember = vi.mocked(isUserDriveMember);
const mockGetDriveIdsForUser = vi.mocked(getDriveIdsForUser);
const mockIsUserMemberOfAnyEventDrive = vi.mocked(isUserMemberOfAnyEventDrive);

const createMockEvent = (overrides = {}) => ({
  id: 'event-1',
  title: 'Test Event',
  description: 'Test description',
  location: 'Test location',
  startAt: new Date('2024-01-15T10:00:00Z'),
  endAt: new Date('2024-01-15T11:00:00Z'),
  allDay: false,
  timezone: 'UTC',
  visibility: 'DRIVE',
  color: 'default',
  recurrenceRule: null,
  driveId: 'drive-1',
  createdById: 'user-123',
  isTrashed: false,
  createdBy: { id: 'user-123', name: 'Test User', image: null },
  attendees: [],
  page: null,
  drive: { id: 'drive-1', name: 'Test Drive', slug: 'test-drive' },
  ...overrides,
});

const createAuthContext = (userId = 'user-123', timezone?: string) => ({
  toolCallId: '1',
  messages: [],
  experimental_context: { userId, accessActor: credentialActor(userId, null), ...(timezone && { timezone }) } as ToolExecutionContext,
});

describe('calendar-read-tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('list_calendar_events', () => {
    it('has correct tool definition', () => {
      assert({
        given: 'list_calendar_events tool',
        should: 'be defined',
        actual: calendarReadTools.list_calendar_events !== undefined,
        expected: true,
      });

      assert({
        given: 'list_calendar_events tool',
        should: 'have description mentioning calendar events',
        actual: calendarReadTools.list_calendar_events.description?.toLowerCase().includes('calendar'),
        expected: true,
      });
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };
      const input = {
        startDate: '2024-01-01',
        endDate: '2024-01-31',
      };

      await expect(
        calendarReadTools.list_calendar_events.execute!(input, context)
      ).rejects.toThrow('User authentication required');
    });

    it('returns error for invalid date format', async () => {
      const input = {
        startDate: 'invalid-date',
        endDate: '2024-01-31',
      };

      const result = await calendarReadTools.list_calendar_events.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'invalid startDate',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'invalid startDate',
        should: 'include error message about date format',
        actual: (result as { error?: string }).error?.toLowerCase().includes('date'),
        expected: true,
      });
    });

    it('returns error when endDate is before startDate', async () => {
      const input = {
        startDate: '2024-01-31',
        endDate: '2024-01-01',
      };

      const result = await calendarReadTools.list_calendar_events.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'endDate before startDate',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'endDate before startDate',
        should: 'include error message',
        actual: (result as { error?: string }).error?.toLowerCase().includes('after'),
        expected: true,
      });
    });

    describe('drive context', () => {
      it('returns error when driveId missing for drive context', async () => {
        const input = {
          startDate: '2024-01-01',
          endDate: '2024-01-31',
          context: 'drive' as const,
        };

        const result = await calendarReadTools.list_calendar_events.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'drive context without driveId',
          should: 'return error',
          actual: (result as { success: boolean }).success,
          expected: false,
        });

        assert({
          given: 'drive context without driveId',
          should: 'include error message about driveId',
          actual: (result as { error?: string }).error?.toLowerCase().includes('driveid'),
          expected: true,
        });
      });

      it('returns error when user lacks drive access', async () => {
        mockIsUserDriveMember.mockResolvedValue(false);

        const input = {
          startDate: '2024-01-01',
          endDate: '2024-01-31',
          context: 'drive' as const,
          driveId: 'drive-1',
        };

        const result = await calendarReadTools.list_calendar_events.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'user without drive access',
          should: 'return error',
          actual: (result as { success: boolean }).success,
          expected: false,
        });

        assert({
          given: 'user without drive access',
          should: 'include error message about access',
          actual: (result as { error?: string }).error?.toLowerCase().includes('access'),
          expected: true,
        });
      });

      it('returns events for drive context with access', async () => {
        mockIsUserDriveMember.mockResolvedValue(true);
        // First select: calendarEventDrives (shared events)
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([]),
          }),
        });
        // Second select: attendee events (innerJoin)
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([]),
            }),
          }),
        });
        mockDb.query.calendarEvents.findMany = vi.fn().mockResolvedValue([
          createMockEvent(),
        ]);

        const input = {
          startDate: '2024-01-01',
          endDate: '2024-01-31',
          context: 'drive' as const,
          driveId: 'drive-1',
        };

        const result = await calendarReadTools.list_calendar_events.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'drive context with access',
          should: 'return success',
          actual: (result as { success: boolean }).success,
          expected: true,
        });

        assert({
          given: 'drive with events',
          should: 'return events array',
          actual: Array.isArray((result as { data: { events: unknown[] } }).data.events),
          expected: true,
        });
      });
    });

    it('BYOK (ADR 0009) given a drive listing on the person\'s own key, should leave out an org event shared into that drive and keep the drive\'s own', async () => {
      mockIsUserDriveMember.mockResolvedValue(true);
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ eventId: 'event-org' }]) }) });
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) });
      mockDb.query.calendarEvents.findMany = vi.fn().mockResolvedValue([
        createMockEvent({ id: 'event-own', driveId: 'personal-drive' }),
        createMockEvent({ id: 'event-org', driveId: 'org-drive' }),
      ]);
      mockGetDrivePolicies.mockImplementation(async (id: string) => (id === 'org-drive' ? { orgId: 'org-1', policies: {} } : null));
      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123', accessActor: credentialActor('user-123', null), aiProvider: 'openrouter', aiModel: 'openai/gpt-5.5', runsModel: true, modelKeySource: 'user_key' } as ToolExecutionContext,
      };

      const result = await calendarReadTools.list_calendar_events.execute!({ startDate: '2024-01-01', endDate: '2024-01-31', context: 'drive' as const, driveId: 'personal-drive' }, context);

      mockGetDrivePolicies.mockImplementation(async () => null);
      expect((result as { data: { events: Array<{ id: string }> } }).data.events.map((event) => event.id)).toEqual(['event-own']);
    });

    describe('user context', () => {
      it('returns empty array when no events found', async () => {
        mockGetDriveIdsForUser.mockResolvedValue([]);
        // Mock attendee events query
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([]),
          }),
        });

        const input = {
          startDate: '2024-01-01',
          endDate: '2024-01-31',
          context: 'user' as const,
          includePersonal: false,
        };

        const result = await calendarReadTools.list_calendar_events.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'user with no accessible events',
          should: 'return success',
          actual: (result as { success: boolean }).success,
          expected: true,
        });

        assert({
          given: 'user with no accessible events',
          should: 'return empty events array',
          actual: (result as { data: { events: unknown[] } }).data.events,
          expected: [],
        });
      });

      it('returns events from accessible drives', async () => {
        mockGetDriveIdsForUser.mockResolvedValue(['drive-1', 'drive-2']);
        // First select: calendarEventDrives (events shared into user's drives)
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([]),
          }),
        });
        // Second select: attendee events
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([]),
          }),
        });
        mockDb.query.calendarEvents.findMany = vi.fn().mockResolvedValue([
          createMockEvent(),
          createMockEvent({ id: 'event-2', title: 'Event 2', driveId: 'drive-2' }),
        ]);

        const input = {
          startDate: '2024-01-01',
          endDate: '2024-01-31',
          context: 'user' as const,
        };

        const result = await calendarReadTools.list_calendar_events.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'user with multiple accessible drives',
          should: 'return success',
          actual: (result as { success: boolean }).success,
          expected: true,
        });

        assert({
          given: 'user with events in accessible drives',
          should: 'return events',
          actual: (result as { data: { events: unknown[] } }).data.events.length,
          expected: 2,
        });
      });
    });

    describe('recurring event expansion', () => {
      const createRecurringEvent = (overrides = {}) => ({
        ...createMockEvent(),
        startAt: new Date('2026-05-19T10:00:00Z'),
        endAt: new Date('2026-05-19T11:00:00Z'),
        recurrenceRule: { frequency: 'WEEKLY' as const, interval: 2 },
        recurrenceExceptions: [],
        metadata: null,
        ...overrides,
      });

      it('drive context: expands biweekly recurring event into window instances when base is before window', async () => {
        mockIsUserDriveMember.mockResolvedValue(true);
        // shared events
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        });
        // attendee events
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
          }),
        });
        mockDb.query.calendarEvents.findMany = vi.fn().mockResolvedValue([createRecurringEvent()]);

        const result = await calendarReadTools.list_calendar_events.execute!(
          { startDate: '2026-06-01', endDate: '2026-07-01', context: 'drive', driveId: 'drive-1' },
          createAuthContext()
        );

        assert({
          given: 'drive context: biweekly event (base May 19) queried Jun 1 – Jul 1',
          should: 'return success',
          actual: (result as { success: boolean }).success,
          expected: true,
        });

        const events = (result as { data: { events: Array<{ startAt: string }> } }).data.events;

        assert({
          given: 'biweekly recurring event with May 19 base, querying Jun 1 – Jul 1',
          should: 'return 3 June instances (Jun 2, Jun 16, Jun 30)',
          actual: events.length,
          expected: 3,
        });

        assert({
          given: 'biweekly recurring event with May 19 base, querying Jun 1 – Jul 1',
          should: 'all returned instances fall within the queried window',
          actual: events.every(
            (e) =>
              new Date(e.startAt) >= new Date('2026-06-01') &&
              new Date(e.startAt) < new Date('2026-07-01')
          ),
          expected: true,
        });
      });

      it('user context: expands biweekly recurring event into window instances when base is before window', async () => {
        mockGetDriveIdsForUser.mockResolvedValue(['drive-1']);
        // shared events into user drives
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        });
        // attendee events
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        });
        mockDb.query.calendarEvents.findMany = vi.fn().mockResolvedValue([createRecurringEvent()]);

        const result = await calendarReadTools.list_calendar_events.execute!(
          { startDate: '2026-06-01', endDate: '2026-07-01', context: 'user' },
          createAuthContext()
        );

        assert({
          given: 'user context: biweekly event (base May 19) queried Jun 1 – Jul 1',
          should: 'return success',
          actual: (result as { success: boolean }).success,
          expected: true,
        });

        const events = (result as { data: { events: Array<{ startAt: string }> } }).data.events;

        assert({
          given: 'biweekly recurring event with May 19 base, querying Jun 1 – Jul 1',
          should: 'return 3 June instances (Jun 2, Jun 16, Jun 30)',
          actual: events.length,
          expected: 3,
        });

        assert({
          given: 'biweekly recurring event with May 19 base, querying Jun 1 – Jul 1',
          should: 'all returned instances fall within the queried window',
          actual: events.every(
            (e) =>
              new Date(e.startAt) >= new Date('2026-06-01') &&
              new Date(e.startAt) < new Date('2026-07-01')
          ),
          expected: true,
        });
      });
    });
  });

  describe('get_calendar_event', () => {
    it('has correct tool definition', () => {
      assert({
        given: 'get_calendar_event tool',
        should: 'be defined',
        actual: calendarReadTools.get_calendar_event !== undefined,
        expected: true,
      });
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };
      const input = { eventId: 'event-1' };

      await expect(
        calendarReadTools.get_calendar_event.execute!(input, context)
      ).rejects.toThrow('User authentication required');
    });

    it('returns error when event not found', async () => {
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(null);
      const input = { eventId: 'non-existent' };

      const result = await calendarReadTools.get_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'non-existent event',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'non-existent event',
        should: 'include error message',
        actual: (result as { error?: string }).error?.toLowerCase().includes('not found'),
        expected: true,
      });
    });

    it('BYOK (ADR 0009) given an org event shared into a personal drive, on a run on the person\'s own key, should refuse it: its home drive decides', async () => {
      const { getAllDriveIdsForEvent } = await import('@pagespace/lib/services/calendar-event-drive-service');
      vi.mocked(getAllDriveIdsForEvent).mockResolvedValueOnce(['org-drive', 'personal-drive']);
      mockGetDrivePolicies.mockImplementation(async (driveId: string) => (driveId === 'org-drive' ? { orgId: 'org-1', policies: {} } : null));
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(createMockEvent({ driveId: 'org-drive' }));
      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123', accessActor: credentialActor('user-123', null), aiProvider: 'openrouter', aiModel: 'openai/gpt-5.5', runsModel: true, modelKeySource: 'user_key' } as ToolExecutionContext,
      };

      const result = await calendarReadTools.get_calendar_event.execute!({ eventId: 'event-1' }, context);

      expect((result as { success: boolean }).success).toBe(false);
      mockGetDrivePolicies.mockImplementation(async () => null);
    });

    it('returns error when user lacks access to event', async () => {
      const event = createMockEvent({
        createdById: 'other-user',
        visibility: 'PRIVATE',
      });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.eventAttendees.findFirst = vi.fn().mockResolvedValue(null);
      const input = { eventId: 'event-1' };

      const result = await calendarReadTools.get_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'private event owned by another user',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'user without access',
        should: 'include permission error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('permission'),
        expected: true,
      });
    });

    it('returns event when user is the creator', async () => {
      const event = createMockEvent({
        createdById: 'user-123',
        attendees: [
          { id: 'att-1', status: 'ACCEPTED', isOrganizer: true, isOptional: false, user: { id: 'user-123', name: 'Test User', image: null } },
        ],
      });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      const input = { eventId: 'event-1', includeAttendees: true };

      const result = await calendarReadTools.get_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'event created by user',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'includeAttendees=true',
        should: 'include attendees in data',
        actual: Array.isArray((result as { data: { event: { attendees: unknown[] } } }).data.event.attendees),
        expected: true,
      });
    });

    it('labels an AI agent account creator/attendee for the model and leaves a human byte-identical (Agent Signup 2c)', async () => {
      const event = createMockEvent({
        createdById: 'user-123',
        createdBy: { id: 'user-123', name: 'Test User', image: null, accountType: 'human' },
        attendees: [
          { id: 'att-1', status: 'ACCEPTED', isOrganizer: true, isOptional: false, user: { id: 'user-123', name: 'Test User', image: null, accountType: 'human' } },
          { id: 'att-2', status: 'PENDING', isOrganizer: false, isOptional: false, user: { id: 'agent-1', name: 'Helper', image: null, accountType: 'agent' } },
        ],
      });
      const findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.calendarEvents.findFirst = findFirst;

      const result = await calendarReadTools.get_calendar_event.execute!(
        { eventId: 'event-1', includeAttendees: true },
        createAuthContext()
      );
      const data = (result as { data: { event: { createdBy: { name: string }; attendees: { name: string }[] } } }).data;

      assert({
        given: 'a human creator and a human + an agent-account attendee',
        should: 'leave human names byte-identical and label the agent account as quoted data',
        actual: [data.event.createdBy.name, ...data.event.attendees.map((a) => a.name)],
        expected: ['Test User', 'Test User', '[AI agent account, self-named] "Helper"'],
      });

      const query = findFirst.mock.calls[0][0] as {
        with: { createdBy: { columns: Record<string, boolean> }; attendees: { with: { user: { columns: Record<string, boolean> } } } };
      };
      assert({
        given: 'the event query',
        should: 'select accountType for the creator and attendee users',
        actual: [query.with.createdBy.columns.accountType, query.with.attendees.with.user.columns.accountType],
        expected: [true, true],
      });
    });

    it('returns event when user is an attendee', async () => {
      const event = createMockEvent({
        createdById: 'other-user',
        visibility: 'ATTENDEES_ONLY',
      });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.eventAttendees.findFirst = vi.fn().mockResolvedValue({
        id: 'att-1',
        eventId: 'event-1',
        userId: 'user-123',
        status: 'PENDING',
      });
      const input = { eventId: 'event-1' };

      const result = await calendarReadTools.get_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user is an attendee of ATTENDEES_ONLY event',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });
    });

    it('includes localStart and localEnd in response when timezone is set', async () => {
      const event = createMockEvent({
        createdById: 'user-123',
        startAt: new Date('2026-02-20T01:00:00Z'),
        endAt: new Date('2026-02-20T02:00:00Z'),
        timezone: 'America/Chicago',
      });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      const input = { eventId: 'event-1' };

      const result = await calendarReadTools.get_calendar_event.execute!(
        input,
        createAuthContext('user-123', 'America/Chicago')
      );

      const eventData = (result as { data: { event: Record<string, unknown> } }).data.event;

      assert({
        given: 'event with user timezone America/Chicago',
        should: 'include localStart field',
        actual: typeof eventData.localStart === 'string' && (eventData.localStart as string).length > 0,
        expected: true,
      });

      assert({
        given: 'event with user timezone America/Chicago',
        should: 'include localEnd field',
        actual: typeof eventData.localEnd === 'string' && (eventData.localEnd as string).length > 0,
        expected: true,
      });

      assert({
        given: 'event at 2026-02-20T01:00:00Z with America/Chicago timezone',
        should: 'show local start as Feb 19 7:00 PM',
        actual: (eventData.localStart as string).includes('7:00 PM'),
        expected: true,
      });
    });

    it('falls back to event timezone when user timezone is not set', async () => {
      const event = createMockEvent({
        createdById: 'user-123',
        startAt: new Date('2026-02-20T01:00:00Z'),
        endAt: new Date('2026-02-20T02:00:00Z'),
        timezone: 'America/Chicago',
      });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      const input = { eventId: 'event-1' };

      const result = await calendarReadTools.get_calendar_event.execute!(
        input,
        createAuthContext('user-123')
      );

      const eventData = (result as { data: { event: Record<string, unknown> } }).data.event;

      assert({
        given: 'no user timezone, event timezone is America/Chicago',
        should: 'use event timezone for localStart',
        actual: (eventData.localStart as string).includes('7:00 PM'),
        expected: true,
      });
    });

    it('returns event when user is drive member for DRIVE visibility', async () => {
      const event = createMockEvent({
        createdById: 'other-user',
        visibility: 'DRIVE',
        driveId: 'drive-1',
      });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.eventAttendees.findFirst = vi.fn().mockResolvedValue(null);
      mockIsUserMemberOfAnyEventDrive.mockResolvedValue(true);
      const input = { eventId: 'event-1' };

      const result = await calendarReadTools.get_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user is drive member for DRIVE visibility event',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });
    });
  });

  describe('check_calendar_availability', () => {
    it('has correct tool definition', () => {
      assert({
        given: 'check_calendar_availability tool',
        should: 'be defined',
        actual: calendarReadTools.check_calendar_availability !== undefined,
        expected: true,
      });

      assert({
        given: 'check_calendar_availability tool',
        should: 'have description about availability',
        actual: calendarReadTools.check_calendar_availability.description?.toLowerCase().includes('available'),
        expected: true,
      });
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };
      const input = {
        startDate: '2024-01-15',
        endDate: '2024-01-16',
        durationMinutes: 60,
      };

      await expect(
        calendarReadTools.check_calendar_availability.execute!(input, context)
      ).rejects.toThrow('User authentication required');
    });

    it('returns error for invalid date format', async () => {
      const input = {
        startDate: 'invalid',
        endDate: '2024-01-16',
        durationMinutes: 60,
      };

      const result = await calendarReadTools.check_calendar_availability.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'invalid date format',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });
    });

    it('returns error when endDate is before startDate', async () => {
      const input = {
        startDate: '2024-01-20',
        endDate: '2024-01-15',
        durationMinutes: 60,
      };

      const result = await calendarReadTools.check_calendar_availability.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'endDate before startDate',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });
    });

    it('returns error when user lacks drive access', async () => {
      mockIsUserDriveMember.mockResolvedValue(false);

      const input = {
        startDate: '2024-01-15',
        endDate: '2024-01-16',
        durationMinutes: 60,
        driveId: 'drive-1',
      };

      const result = await calendarReadTools.check_calendar_availability.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user without drive access',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'user without drive access',
        should: 'include access error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('access'),
        expected: true,
      });
    });

    it('returns free slots when calendar is empty', async () => {
      mockGetDriveIdsForUser.mockResolvedValue([]);
      // Mock attendee events query
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      });
      mockDb.query.calendarEvents.findMany = vi.fn().mockResolvedValue([]);

      const input = {
        startDate: '2024-01-15T09:00:00Z',
        endDate: '2024-01-15T17:00:00Z',
        durationMinutes: 60,
        workingHoursStart: 9,
        workingHoursEnd: 17,
      };

      const result = await calendarReadTools.check_calendar_availability.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'empty calendar',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'empty calendar',
        should: 'return free slots',
        actual: (result as { data: { freeSlots: unknown[] } }).data.freeSlots.length > 0,
        expected: true,
      });
    });

    it('returns no slots when calendar is fully booked', async () => {
      mockGetDriveIdsForUser.mockResolvedValue([]);
      // Mock attendee events query
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      });
      // One long event covering the entire search window
      mockDb.query.calendarEvents.findMany = vi.fn().mockResolvedValue([
        {
          id: 'event-1',
          title: 'All-day meeting',
          startAt: new Date('2024-01-15T09:00:00Z'),
          endAt: new Date('2024-01-15T17:00:00Z'),
          allDay: false,
        },
      ]);

      const input = {
        startDate: '2024-01-15T09:00:00Z',
        endDate: '2024-01-15T17:00:00Z',
        durationMinutes: 60,
        workingHoursStart: 9,
        workingHoursEnd: 17,
      };

      const result = await calendarReadTools.check_calendar_availability.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'fully booked calendar',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'fully booked calendar',
        should: 'return no free slots',
        actual: (result as { data: { freeSlots: unknown[] } }).data.freeSlots.length,
        expected: 0,
      });
    });

    it('finds gaps between meetings', async () => {
      mockGetDriveIdsForUser.mockResolvedValue([]);
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      });
      // Two meetings with a 2-hour gap
      mockDb.query.calendarEvents.findMany = vi.fn().mockResolvedValue([
        {
          id: 'event-1',
          title: 'Morning meeting',
          startAt: new Date('2024-01-15T09:00:00Z'),
          endAt: new Date('2024-01-15T10:00:00Z'),
          allDay: false,
        },
        {
          id: 'event-2',
          title: 'Afternoon meeting',
          startAt: new Date('2024-01-15T14:00:00Z'),
          endAt: new Date('2024-01-15T15:00:00Z'),
          allDay: false,
        },
      ]);

      const input = {
        startDate: '2024-01-15T09:00:00Z',
        endDate: '2024-01-15T17:00:00Z',
        durationMinutes: 60,
        workingHoursStart: 9,
        workingHoursEnd: 17,
      };

      const result = await calendarReadTools.check_calendar_availability.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'calendar with gaps between meetings',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'calendar with gaps',
        should: 'find free slots',
        actual: (result as { data: { freeSlots: unknown[] } }).data.freeSlots.length > 0,
        expected: true,
      });
    });
  });
});
