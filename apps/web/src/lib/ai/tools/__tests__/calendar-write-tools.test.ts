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
    insert: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    delete: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    values: vi.fn().mockReturnThis(),
    returning: vi.fn(),
    transaction: vi.fn(),
    query: {
      calendarEvents: { findFirst: vi.fn() },
      eventAttendees: { findFirst: vi.fn() },
    },
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  ne: vi.fn(),
  inArray: vi.fn(),
  sql: vi.fn(),
}));
vi.mock('@pagespace/db/schema/workflow-runs', () => ({
  workflowRuns: {
    id: 'id',
    workflowId: 'workflowId',
    sourceTable: 'sourceTable',
    sourceId: 'sourceId',
    status: 'status',
  },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: {
    id: 'id',
    type: 'type',
    title: 'title',
    isTrashed: 'isTrashed',
    driveId: 'driveId',
  },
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
  },
  eventAttendees: {
    id: 'id',
    eventId: 'eventId',
    userId: 'userId',
    status: 'status',
    isOrganizer: 'isOrganizer',
  },
}));
vi.mock('@pagespace/db/schema/calendar-triggers', () => ({
  calendarTriggers: {
    id: 'id',
    calendarEventId: 'calendarEventId',
    status: 'status',
    triggerAt: 'triggerAt',
  },
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
    isUserDriveMember: vi.fn(),
    getUserAccessLevel: async () => ({ canView: true, canEdit: false, canShare: false, canDelete: false }),
}));

vi.mock('@pagespace/lib/services/drive-member-service', () => ({
    getDriveRecipientUserIds: vi.fn(),
}));

// [D-OW-33] the lapse guards: no org drive is lapsed in these tests (proven against real Postgres in
// services/api/__tests__/org-lapse-loosening.integration.test.ts).
vi.mock('@pagespace/lib/permissions/org-lapse-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/permissions/org-lapse-guard')>()),
  checkCalendarVisibilityMayLoosen: vi.fn(async () => null),
  checkDriveMayLoosen: vi.fn(async () => null),
}));
vi.mock('@pagespace/lib/services/calendar-event-drive-service', () => ({
    getAllMemberUserIdsForEvent: vi.fn(),
    getAllDriveIdsForEvent: vi.fn().mockResolvedValue(['drive-1']),
}));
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

vi.mock('@/lib/websocket/calendar-events', () => ({
  broadcastCalendarEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/workflows/calendar-trigger-helpers', () => ({
  createCalendarTriggerWorkflow: vi.fn().mockResolvedValue({ workflowId: 'wf-1', triggerId: 'trg-1' }),
  upsertCalendarTriggerWorkflowInTx: vi.fn().mockResolvedValue({ workflowId: 'wf-1', triggerId: 'trg-1' }),
  removeCalendarTrigger: vi.fn().mockResolvedValue(undefined),
  resyncCalendarTriggerTimings: vi.fn().mockResolvedValue(undefined),
  validateCalendarAgentTrigger: vi.fn().mockResolvedValue({ agentPageId: 'agent-1' }),
}));

vi.mock('@/lib/logging/mask', () => ({
  maskIdentifier: vi.fn((id) => `***${id?.slice(-4) || ''}`),
}));

// Mock chrono-node - helper to parse time from string
const parseTimeFromString = (input: string): { hours: number; minutes: number } => {
  const timeMatch = input.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (timeMatch) {
    let hours = parseInt(timeMatch[1], 10);
    const minutes = timeMatch[2] ? parseInt(timeMatch[2], 10) : 0;
    const ampm = timeMatch[3]?.toLowerCase();
    if (ampm === 'pm' && hours !== 12) hours += 12;
    if (ampm === 'am' && hours === 12) hours = 0;
    return { hours, minutes };
  }
  return { hours: 9, minutes: 0 }; // default
};

vi.mock('chrono-node', () => ({
  default: {
    parseDate: vi.fn((input: string) => {
      if (input.toLowerCase().includes('tomorrow')) {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        const { hours, minutes } = parseTimeFromString(input);
        tomorrow.setHours(hours, minutes, 0, 0);
        return tomorrow;
      }
      if (input.toLowerCase().includes('next monday')) {
        const nextMonday = new Date();
        const daysUntilMonday = (8 - nextMonday.getDay()) % 7 || 7;
        nextMonday.setDate(nextMonday.getDate() + daysUntilMonday);
        const { hours, minutes } = parseTimeFromString(input);
        nextMonday.setHours(hours, minutes, 0, 0);
        return nextMonday;
      }
      return null;
    }),
  },
  parseDate: vi.fn((input: string) => {
    if (input.toLowerCase().includes('tomorrow')) {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      const { hours, minutes } = parseTimeFromString(input);
      tomorrow.setHours(hours, minutes, 0, 0);
      return tomorrow;
    }
    if (input.toLowerCase().includes('next monday')) {
      const nextMonday = new Date();
      const daysUntilMonday = (8 - nextMonday.getDay()) % 7 || 7;
      nextMonday.setDate(nextMonday.getDate() + daysUntilMonday);
      const { hours, minutes } = parseTimeFromString(input);
      nextMonday.setHours(hours, minutes, 0, 0);
      return nextMonday;
    }
    return null;
  }),
}));

import { calendarWriteTools } from '../calendar-write-tools';
import { AgentTriggerInputError } from '@/lib/workflows/agent-trigger-shared';
import { db } from '@pagespace/db/db'
import { isUserDriveMember } from '@pagespace/lib/permissions/permissions';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { getAllMemberUserIdsForEvent } from '@pagespace/lib/services/calendar-event-drive-service';
import { broadcastCalendarEvent } from '@/lib/websocket/calendar-events';
import { resyncCalendarTriggerTimings, upsertCalendarTriggerWorkflowInTx } from '@/lib/workflows/calendar-trigger-helpers';
import type { ToolExecutionContext } from '../../core/types';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const mockDb = vi.mocked(db);
const mockIsUserDriveMember = vi.mocked(isUserDriveMember);
const mockGetDriveRecipientUserIds = vi.mocked(getDriveRecipientUserIds);
const mockGetAllMemberUserIdsForEvent = vi.mocked(getAllMemberUserIdsForEvent);
const mockBroadcastCalendarEvent = vi.mocked(broadcastCalendarEvent);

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
  ...overrides,
});

const createAuthContext = (userId = 'user-123') => ({
  toolCallId: '1',
  messages: [],
  experimental_context: { userId, accessActor: credentialActor(userId, null) } as ToolExecutionContext,
});

describe('calendar-write-tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default transaction: invoke the callback with `mockDb` so existing
    // chains (insert/values/returning) keep working without per-test setup.
    // Tests that need fine-grained tx control (e.g. agentTrigger paths)
    // override this with their own mockImplementation.
    (mockDb.transaction as ReturnType<typeof vi.fn>).mockImplementation(
      async (fn: (tx: unknown) => unknown) => fn(mockDb),
    );
  });

  describe('create_calendar_event', () => {
    it('has correct tool definition', () => {
      assert({
        given: 'create_calendar_event tool',
        should: 'be defined',
        actual: calendarWriteTools.create_calendar_event !== undefined,
        expected: true,
      });

      assert({
        given: 'create_calendar_event tool',
        should: 'have description mentioning natural language dates',
        actual: calendarWriteTools.create_calendar_event.description?.toLowerCase().includes('natural language'),
        expected: true,
      });
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };
      const input = {
        title: 'Test Event',
        startAt: '2024-01-15T10:00:00Z',
        endAt: '2024-01-15T11:00:00Z',
      };

      await expect(
        calendarWriteTools.create_calendar_event.execute!(input, context)
      ).rejects.toThrow('User authentication required');
    });

    it('creates event with ISO 8601 dates', async () => {
      const newEvent = createMockEvent();
      (mockDb.insert as ReturnType<typeof vi.fn>).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([newEvent]),
        }),
      });

      const input = {
        title: 'Test Event',
        startAt: '2024-01-15T10:00:00Z',
        endAt: '2024-01-15T11:00:00Z',
      };

      const result = await calendarWriteTools.create_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'valid ISO 8601 dates',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'successful event creation',
        should: 'return event id',
        actual: typeof (result as { data: { id: string } }).data.id,
        expected: 'string',
      });
    });

    it('creates event with natural language dates', async () => {
      const newEvent = createMockEvent();
      (mockDb.insert as ReturnType<typeof vi.fn>).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([newEvent]),
        }),
      });

      const input = {
        title: 'Team Meeting',
        startAt: 'tomorrow at 3pm',
        endAt: 'tomorrow at 4pm',
      };

      const result = await calendarWriteTools.create_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'natural language dates',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });
    });

    it('returns error when endDate before startDate', async () => {
      const input = {
        title: 'Test Event',
        startAt: '2024-01-15T15:00:00Z',
        endAt: '2024-01-15T10:00:00Z',
      };

      const result = await calendarWriteTools.create_calendar_event.execute!(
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

    it('returns error when user lacks drive access', async () => {
      mockIsUserDriveMember.mockResolvedValue(false);

      const input = {
        title: 'Test Event',
        startAt: '2024-01-15T10:00:00Z',
        endAt: '2024-01-15T11:00:00Z',
        driveId: 'drive-1',
      };

      const result = await calendarWriteTools.create_calendar_event.execute!(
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

    it('returns error when PRIVATE event has attendees', async () => {
      mockIsUserDriveMember.mockResolvedValue(true);

      const input = {
        title: 'Test Event',
        startAt: '2024-01-15T10:00:00Z',
        endAt: '2024-01-15T11:00:00Z',
        driveId: 'drive-1', // Must be a drive event to test PRIVATE visibility (personal events have separate check)
        visibility: 'PRIVATE' as const,
        attendeeIds: ['other-user'],
      };

      const result = await calendarWriteTools.create_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'PRIVATE event with attendees',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'PRIVATE event with attendees',
        should: 'include error about private events',
        actual: (result as { error?: string }).error?.toLowerCase().includes('private'),
        expected: true,
      });
    });

    it('returns error when attendees are not drive members', async () => {
      mockIsUserDriveMember.mockResolvedValue(true);
      mockGetDriveRecipientUserIds.mockResolvedValue(['user-123', 'user-456']);

      const input = {
        title: 'Test Event',
        startAt: '2024-01-15T10:00:00Z',
        endAt: '2024-01-15T11:00:00Z',
        driveId: 'drive-1',
        attendeeIds: ['non-member'],
      };

      const result = await calendarWriteTools.create_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'attendee not in drive',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'attendee not in drive',
        should: 'include error about drive members',
        actual: (result as { error?: string }).error?.toLowerCase().includes('member'),
        expected: true,
      });
    });

    it('broadcasts event after creation', async () => {
      const newEvent = createMockEvent();
      (mockDb.insert as ReturnType<typeof vi.fn>).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([newEvent]),
        }),
      });

      const input = {
        title: 'Test Event',
        startAt: '2024-01-15T10:00:00Z',
        endAt: '2024-01-15T11:00:00Z',
      };

      await calendarWriteTools.create_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'successful event creation',
        should: 'broadcast event',
        actual: mockBroadcastCalendarEvent.mock.calls.length,
        expected: 1,
      });

      assert({
        given: 'broadcast call',
        should: 'include correct operation',
        actual: mockBroadcastCalendarEvent.mock.calls[0][0].operation,
        expected: 'created',
      });
    });

    describe('agentTrigger', () => {
      it('passes recurrenceRule to upsertCalendarTriggerWorkflowInTx when agentTrigger + recurrence are combined', async () => {
        mockIsUserDriveMember.mockResolvedValue(true);

        // Return a valid AI_CHAT agent page for the agent-page lookup via
        // db.select({...}).from(pages).where(...)
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValueOnce([{
              id: 'agent-1',
              type: 'AI_CHAT',
              title: 'Test Agent',
              isTrashed: false,
              driveId: 'drive-1',
            }]),
          }),
        });

        const newEvent = createMockEvent({ recurrenceRule: { frequency: 'WEEKLY', interval: 1 } });
        (mockDb.insert as ReturnType<typeof vi.fn>).mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([newEvent]),
          }),
        });

        const input = {
          title: 'Recurring Agent Task',
          startAt: '2024-06-15T10:00:00Z',
          endAt: '2024-06-15T10:30:00Z',
          driveId: 'drive-1',
          recurrence: { frequency: 'WEEKLY' as const, interval: 1 },
          agentTrigger: {
            agentPageId: 'agent-1',
            prompt: 'Do something',
          },
        };

        await calendarWriteTools.create_calendar_event.execute!(input, createAuthContext());

        const upsertCalls = vi.mocked(upsertCalendarTriggerWorkflowInTx).mock.calls;
        assert({
          given: 'agentTrigger with recurrence',
          should: 'call upsertCalendarTriggerWorkflowInTx with the recurrence rule',
          actual: upsertCalls.some(
            ([, params]) => (params as { recurrenceRule?: { frequency: string } }).recurrenceRule?.frequency === 'WEEKLY',
          ),
          expected: true,
        });
      });

      it.each([
        ['a page that is not an agent', { type: 'DOCUMENT', isTrashed: false }],
        ['an agent in the trash', { type: 'AI_CHAT', isTrashed: true }],
      ])('names %s by id when it refuses it', async (_name, row) => {
        mockIsUserDriveMember.mockResolvedValue(true);
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValueOnce([{ id: 'agent-1', title: 'Some Title', driveId: 'drive-1', ...row }]),
          }),
        });

        const result = await calendarWriteTools.create_calendar_event.execute!({
          title: 'Scheduled Task',
          driveId: 'drive-1',
          startAt: '2024-06-15T10:00:00Z',
          endAt: '2024-06-15T10:30:00Z',
          agentTrigger: { agentPageId: 'agent-1', prompt: 'Do something' },
        } as never, createAuthContext()) as { success: boolean; error: string };

        assert({
          given: 'an agent page the tool refuses',
          should: 'name it by the id the caller sent, not its title',
          actual: { success: result.success, id: result.error.includes('agent-1'), title: result.error.includes('Some Title') },
          expected: { success: false, id: true, title: false },
        });
      });

      it('returns error when agentTrigger used without driveId', async () => {
        const input = {
          title: 'Scheduled Task',
          startAt: '2024-06-15T10:00:00Z',
          endAt: '2024-06-15T10:30:00Z',
          agentTrigger: {
            agentPageId: 'agent-1',
            prompt: 'Do something',
          },
        };

        const result = await calendarWriteTools.create_calendar_event.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'agentTrigger without driveId',
          should: 'return error requiring drive event',
          actual: (result as { success: boolean }).success,
          expected: false,
        });

        assert({
          given: 'agentTrigger without driveId',
          should: 'mention driveId in error',
          actual: (result as { error?: string }).error?.includes('driveId'),
          expected: true,
        });
      });

      it('returns error when agentTrigger lacks prompt and instructionPageId', async () => {
        mockIsUserDriveMember.mockResolvedValue(true);

        const input = {
          title: 'Scheduled Task',
          startAt: '2024-06-15T10:00:00Z',
          endAt: '2024-06-15T10:30:00Z',
          driveId: 'drive-1',
          agentTrigger: {
            agentPageId: 'agent-1',
          },
        };

        const result = await calendarWriteTools.create_calendar_event.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'agentTrigger without prompt or instructionPageId',
          should: 'return error',
          actual: (result as { success: boolean }).success,
          expected: false,
        });

        assert({
          given: 'missing prompt and instructionPageId',
          should: 'mention prompt or instructionPageId',
          actual: (result as { error?: string }).error?.includes('prompt'),
          expected: true,
        });
      });

      it('returns error when agent page not found', async () => {
        mockIsUserDriveMember.mockResolvedValue(true);

        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([]),
          }),
        });

        const input = {
          title: 'Scheduled Task',
          startAt: '2024-06-15T10:00:00Z',
          endAt: '2024-06-15T10:30:00Z',
          driveId: 'drive-1',
          agentTrigger: {
            agentPageId: 'nonexistent',
            prompt: 'Do something',
          },
        };

        const result = await calendarWriteTools.create_calendar_event.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'non-existent agent page',
          should: 'return error',
          actual: (result as { success: boolean }).success,
          expected: false,
        });

        assert({
          given: 'non-existent agent page',
          should: 'suggest list_agents',
          actual: (result as { error?: string }).error?.includes('list_agents'),
          expected: true,
        });
      });

      it('returns error when agent page is not AI_CHAT type', async () => {
        mockIsUserDriveMember.mockResolvedValue(true);

        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{
              id: 'page-1', type: 'DOCUMENT', title: 'My Doc', isTrashed: false, driveId: 'drive-1',
            }]),
          }),
        });

        const input = {
          title: 'Scheduled Task',
          startAt: '2024-06-15T10:00:00Z',
          endAt: '2024-06-15T10:30:00Z',
          driveId: 'drive-1',
          agentTrigger: {
            agentPageId: 'page-1',
            prompt: 'Do something',
          },
        };

        const result = await calendarWriteTools.create_calendar_event.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'non-AI_CHAT page',
          should: 'return error',
          actual: (result as { success: boolean }).success,
          expected: false,
        });

        assert({
          given: 'non-AI_CHAT page',
          should: 'mention AI_CHAT in error',
          actual: (result as { error?: string }).error?.includes('AI_CHAT'),
          expected: true,
        });
      });

      it('returns error when agent page is trashed', async () => {
        mockIsUserDriveMember.mockResolvedValue(true);

        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{
              id: 'agent-1', type: 'AI_CHAT', title: 'Dead Agent', isTrashed: true, driveId: 'drive-1',
            }]),
          }),
        });

        const input = {
          title: 'Scheduled Task',
          startAt: '2024-06-15T10:00:00Z',
          endAt: '2024-06-15T10:30:00Z',
          driveId: 'drive-1',
          agentTrigger: {
            agentPageId: 'agent-1',
            prompt: 'Do something',
          },
        };

        const result = await calendarWriteTools.create_calendar_event.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'trashed agent page',
          should: 'return error',
          actual: (result as { success: boolean }).success,
          expected: false,
        });

        assert({
          given: 'trashed agent page',
          should: 'mention trash in error',
          actual: (result as { error?: string }).error?.includes('trash'),
          expected: true,
        });
      });

      it('returns error when agent page is personal (no driveId)', async () => {
        mockIsUserDriveMember.mockResolvedValue(true);

        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{
              id: 'agent-1', type: 'AI_CHAT', title: 'My Agent', isTrashed: false, driveId: null,
            }]),
          }),
        });

        const input = {
          title: 'Scheduled Task',
          startAt: '2024-06-15T10:00:00Z',
          endAt: '2024-06-15T10:30:00Z',
          driveId: 'drive-1',
          agentTrigger: {
            agentPageId: 'agent-1',
            prompt: 'Do something',
          },
        };

        const result = await calendarWriteTools.create_calendar_event.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'personal agent page',
          should: 'return error',
          actual: (result as { success: boolean }).success,
          expected: false,
        });

        assert({
          given: 'personal agent page',
          should: 'mention drive-based agent',
          actual: (result as { error?: string }).error?.includes('drive-based'),
          expected: true,
        });
      });

      it('returns error when context page is from a different drive', async () => {
        mockIsUserDriveMember.mockResolvedValue(true);

        // First select: agent page validation (same drive — OK)
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{
              id: 'agent-1', type: 'AI_CHAT', title: 'My Agent', isTrashed: false, driveId: 'drive-1',
            }]),
          }),
        });

        // Second select: context page validation (different drive)
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{
              id: 'ctx-page-1', driveId: 'drive-other', isTrashed: false,
            }]),
          }),
        });

        const input = {
          title: 'Scheduled Task',
          startAt: '2024-06-15T10:00:00Z',
          endAt: '2024-06-15T10:30:00Z',
          driveId: 'drive-1',
          agentTrigger: {
            agentPageId: 'agent-1',
            prompt: 'Do something',
            contextPageIds: ['ctx-page-1'],
          },
        };

        const result = await calendarWriteTools.create_calendar_event.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'context page from a different drive',
          should: 'return error',
          actual: (result as { success: boolean }).success,
          expected: false,
        });

        assert({
          given: 'cross-drive context page',
          should: 'mention same drive requirement',
          actual: (result as { error?: string }).error?.toLowerCase().includes('same drive'),
          expected: true,
        });
      });

      it('creates trigger and returns triggerId on success', async () => {
        mockIsUserDriveMember.mockResolvedValue(true);

        // Agent validation query
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{
              id: 'agent-1', type: 'AI_CHAT', title: 'My Agent', isTrashed: false, driveId: 'drive-1',
            }]),
          }),
        });

        // The full create flow runs inside one db.transaction now (event +
        // attendees + helper-driven trigger pair + metadata update). Build a
        // tx mock whose insert chain returns event-then-workflow-then-trigger
        // returning rows in that order, and supports update().set().where().
        const newEvent = createMockEvent({ id: 'event-new' });
        let insertCount = 0;
        (mockDb.transaction as ReturnType<typeof vi.fn>).mockImplementation(async (fn: (tx: unknown) => unknown) => {
          const mockTx = {
            insert: vi.fn().mockImplementation(() => {
              insertCount += 1;
              // Order:
              //   1: calendarEvents (returning [event])
              //   2: eventAttendees (creator) — no returning
              //   3: eventAttendees (others) — only when otherAttendees > 0
              //   workflows + calendar_triggers via helper, with returning
              const isOtherAttendeesPresent = false; // this fixture has no otherAttendees
              const valuesReturn = (() => {
                if (insertCount === 1) return { returning: vi.fn().mockResolvedValue([newEvent]) };
                if (insertCount === 2) return undefined; // creator attendee, no .returning
                // From here on, helper inserts workflows then calendar_triggers, both with returning.
                const helperStep = isOtherAttendeesPresent ? insertCount - 3 : insertCount - 2;
                if (helperStep === 1) return { returning: vi.fn().mockResolvedValue([{ id: 'wf-1' }]) };
                if (helperStep === 2) return { returning: vi.fn().mockResolvedValue([{ id: 'trg-1' }]) };
                return undefined;
              })();
              return { values: vi.fn().mockReturnValue(valuesReturn) };
            }),
            update: vi.fn().mockReturnValue({
              set: vi.fn().mockReturnValue({
                where: vi.fn().mockResolvedValue(undefined),
              }),
            }),
          };
          return fn(mockTx);
        });

        const input = {
          title: 'Deploy Check',
          startAt: '2024-06-15T10:00:00Z',
          endAt: '2024-06-15T10:15:00Z',
          driveId: 'drive-1',
          agentTrigger: {
            agentPageId: 'agent-1',
            prompt: 'Check deploy status',
          },
        };

        const result = await calendarWriteTools.create_calendar_event.execute!(
          input,
          createAuthContext()
        );

        assert({
          given: 'valid agentTrigger',
          should: 'return success',
          actual: (result as { success: boolean }).success,
          expected: true,
        });

        assert({
          given: 'successful trigger creation',
          should: 'return triggerId in data',
          actual: (result as { data: { triggerId?: string } }).data.triggerId,
          expected: 'trg-1',
        });

        assert({
          given: 'successful trigger creation',
          should: 'mention agent in summary',
          actual: (result as { summary?: string }).summary?.includes('My Agent'),
          expected: true,
        });
      });
    });
  });

  describe('update_calendar_event', () => {
    it('has correct tool definition', () => {
      assert({
        given: 'update_calendar_event tool',
        should: 'be defined',
        actual: calendarWriteTools.update_calendar_event !== undefined,
        expected: true,
      });
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };
      const input = { eventId: 'event-1', title: 'Updated Title' };

      await expect(
        calendarWriteTools.update_calendar_event.execute!(input, context)
      ).rejects.toThrow('User authentication required');
    });

    it('returns error when event not found', async () => {
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(null);
      const input = { eventId: 'non-existent', title: 'Updated Title' };

      const result = await calendarWriteTools.update_calendar_event.execute!(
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
        should: 'include not found error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('not found'),
        expected: true,
      });
    });

    it('denies a drive-scoped token editing the owner\'s PERSONAL (drive-less) event — Story 6', async () => {
      // The owner created this personal event; the key would pass the creator
      // check, but a drive-scoped key has no identity power outside its drives.
      const event = createMockEvent({ createdById: 'user-123', driveId: null });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);

      const scopedContext = {
        toolCallId: '1',
        messages: [],
        experimental_context: {
          userId: 'user-123', accessActor: credentialActor('user-123', null),
          mcpAllowedDriveIds: ['drive-A'],
          mcpTokenId: 'token-1',
        } as ToolExecutionContext,
      };

      const result = await calendarWriteTools.update_calendar_event.execute!(
        { eventId: 'event-1', title: 'Updated Title' },
        scopedContext
      );

      assert({
        given: 'a drive-scoped token and a personal event',
        should: 'deny the edit',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'a drive-scoped token and a personal event',
        should: 'explain the personal-event lane',
        actual: (result as { error?: string }).error?.toLowerCase().includes('personal'),
        expected: true,
      });
    });

    it('returns error when user is not the creator', async () => {
      const event = createMockEvent({ createdById: 'other-user' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      const input = { eventId: 'event-1', title: 'Updated Title' };

      const result = await calendarWriteTools.update_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user is not event creator',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'user is not event creator',
        should: 'include creator error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('creator'),
        expected: true,
      });
    });

    it('updates event when user is creator', async () => {
      const event = createMockEvent({ createdById: 'user-123' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...event, title: 'Updated Title' }]),
          }),
        }),
      });
      // Mock attendees query for broadcast
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ userId: 'user-123' }]),
        }),
      });

      const input = { eventId: 'event-1', title: 'Updated Title' };

      const result = await calendarWriteTools.update_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user is event creator',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });
    });

    it('broadcasts update after modification', async () => {
      const event = createMockEvent({ createdById: 'user-123' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([event]),
          }),
        }),
      });
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ userId: 'user-123' }]),
        }),
      });

      const input = { eventId: 'event-1', title: 'Updated Title' };

      await calendarWriteTools.update_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'successful update',
        should: 'broadcast event',
        actual: mockBroadcastCalendarEvent.mock.calls.length,
        expected: 1,
      });

      assert({
        given: 'broadcast call',
        should: 'include updated operation',
        actual: mockBroadcastCalendarEvent.mock.calls[0][0].operation,
        expected: 'updated',
      });
    });

    it('removes attendees when visibility changes to PRIVATE', async () => {
      // Existing event with DRIVE visibility
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue({
        id: 'event-1',
        title: 'Team Meeting',
        createdById: 'user-123',
        driveId: 'drive-1',
        visibility: 'DRIVE',
        startAt: new Date('2024-01-15T10:00:00Z'),
        endAt: new Date('2024-01-15T11:00:00Z'),
        isTrashed: false,
      });

      // Mock update returning updated event
      (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([
              {
                id: 'event-1',
                title: 'Team Meeting',
                driveId: 'drive-1',
                visibility: 'PRIVATE',
                startAt: new Date('2024-01-15T10:00:00Z'),
                endAt: new Date('2024-01-15T11:00:00Z'),
              },
            ]),
          }),
        }),
      });

      // Mock delete returning removed attendees
      (mockDb.delete as ReturnType<typeof vi.fn>).mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            { userId: 'attendee-1' },
            { userId: 'attendee-2' },
          ]),
        }),
      });

      // Mock select for getting attendee IDs
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ userId: 'user-123' }]),
        }),
      });

      const input = { eventId: 'event-1', visibility: 'PRIVATE' as const };

      const result = await calendarWriteTools.update_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'visibility change to PRIVATE',
        should: 'return success with attendee removal info',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'visibility change to PRIVATE with attendees',
        should: 'include attendeesRemoved in stats',
        actual: (result as { stats: { attendeesRemoved?: number } }).stats.attendeesRemoved,
        expected: 2,
      });

      assert({
        given: 'visibility change to PRIVATE',
        should: 'mention removed attendees in summary',
        actual: (result as { summary?: string }).summary?.includes('removed'),
        expected: true,
      });
    });

    it.each([
      { change: 'a new start', input: { startAt: '2024-01-15T10:30:00Z' }, start: '2024-01-15T10:30:00Z', rule: { frequency: 'DAILY', interval: 1 } },
      { change: 'a new repeat rule', input: { recurrence: { frequency: 'WEEKLY', interval: 1 } }, start: '2024-01-15T10:00:00Z', rule: { frequency: 'WEEKLY', interval: 1 } },
      { change: 'the repeat rule removed', input: { recurrence: null }, start: '2024-01-15T10:00:00Z', rule: null },
      { change: 'only a new title', input: { title: 'Standup' }, start: null, rule: null },
    ] as const)('given $change and no agentTrigger, should move the waiting runs only when the times change', async ({ input, start, rule }) => {
      const event = {
        ...createMockEvent({
          createdById: 'user-123',
          startAt: new Date('2024-01-15T10:00:00Z'),
          endAt: new Date('2024-01-15T12:00:00Z'),
        }),
        recurrenceRule: { frequency: 'DAILY', interval: 1 },
        recurrenceExceptions: ['2024-01-17'],
      };
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
        set: vi.fn((values: object) => ({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ ...event, ...values }]) }),
        })),
      });
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ userId: 'user-123' }]) }),
      });
      vi.mocked(resyncCalendarTriggerTimings).mockClear();

      const result = await calendarWriteTools.update_calendar_event.execute!({ eventId: 'event-1', ...input }, createAuthContext());

      expect((result as { success: boolean }).success).toBe(true);
      expect(vi.mocked(resyncCalendarTriggerTimings).mock.calls.map((call) => call.slice(1))).toEqual(
        start === null ? [] : [['event-1', new Date(start), rule, ['2024-01-17']]],
      );
    });

    describe('agentTrigger', () => {
      it('forwards an agentTrigger object to upsertCalendarTriggerWorkflow', async () => {
        const event = createMockEvent({ createdById: 'user-123', driveId: 'drive-1' });
        mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
        (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([event]),
            }),
          }),
        });
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        });

        const { upsertCalendarTriggerWorkflowInTx } = await import('@/lib/workflows/calendar-trigger-helpers');
        const result = await calendarWriteTools.update_calendar_event.execute!(
          {
            eventId: 'event-1',
            agentTrigger: {
              agentPageId: 'agent-1',
              prompt: 'run prep',
              instructionPageId: 'instr-1',
              contextPageIds: ['ctx-a'],
            },
          },
          createAuthContext(),
        );

        assert({
          given: 'agentTrigger object on update_calendar_event',
          should: 'return success',
          actual: (result as { success: boolean }).success,
          expected: true,
        });

        expect(upsertCalendarTriggerWorkflowInTx).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            calendarEventId: 'event-1',
            agentTrigger: expect.objectContaining({
              agentPageId: 'agent-1',
              instructionPageId: 'instr-1',
              contextPageIds: ['ctx-a'],
            }),
          }),
        );
      });

      it.each([
        ['answers with the reason a trigger was refused', new AgentTriggerInputError('Agent must be in the same drive as the event'), { success: false, error: 'Agent must be in the same drive as the event' }],
        ['keeps the values of a failed query out of its error', new Error('Failed query: select\nparams: bound-value'), 'Failed to update calendar event: Failed query: select\nparams: [redacted]'],
      ])('%s', async (_name, thrown, expected) => {
        mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(createMockEvent({ createdById: 'user-123', driveId: 'drive-1' }));
        const { validateCalendarAgentTrigger } = await import('@/lib/workflows/calendar-trigger-helpers');
        vi.mocked(validateCalendarAgentTrigger).mockRejectedValueOnce(thrown);
        const answer = await Promise.resolve(calendarWriteTools.update_calendar_event.execute!(
          { eventId: 'event-1', agentTrigger: { agentPageId: 'agent-1', prompt: 'p' } },
          createAuthContext(),
        )).catch((error: Error) => error.message);
        expect(answer).toEqual(expected);
      });

      it('removes the trigger when agentTrigger is null', async () => {
        const event = createMockEvent({ createdById: 'user-123', driveId: 'drive-1' });
        mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
        (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([event]),
            }),
          }),
        });
        (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        });

        const { removeCalendarTrigger } = await import('@/lib/workflows/calendar-trigger-helpers');
        const result = await calendarWriteTools.update_calendar_event.execute!(
          { eventId: 'event-1', agentTrigger: null },
          createAuthContext(),
        );

        assert({
          given: 'agentTrigger=null on update_calendar_event',
          should: 'return success',
          actual: (result as { success: boolean }).success,
          expected: true,
        });

        expect(removeCalendarTrigger).toHaveBeenCalledWith(expect.anything(), 'event-1');
      });

      it('rejects an agent-trigger upsert on a personal (no driveId) event', async () => {
        const personalEvent = createMockEvent({ createdById: 'user-123', driveId: null });
        mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(personalEvent);
        (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([personalEvent]),
            }),
          }),
        });

        const { upsertCalendarTriggerWorkflowInTx } = await import('@/lib/workflows/calendar-trigger-helpers');
        const result = await calendarWriteTools.update_calendar_event.execute!(
          {
            eventId: 'event-1',
            agentTrigger: { agentPageId: 'agent-1', prompt: 'p' },
          },
          createAuthContext(),
        );

        assert({
          given: 'agentTrigger upsert on a personal event',
          should: 'return error',
          actual: (result as { success: boolean }).success,
          expected: false,
        });

        expect(upsertCalendarTriggerWorkflowInTx).not.toHaveBeenCalled();
      });
    });
  });

  describe('delete_calendar_event', () => {
    it('has correct tool definition', () => {
      assert({
        given: 'delete_calendar_event tool',
        should: 'be defined',
        actual: calendarWriteTools.delete_calendar_event !== undefined,
        expected: true,
      });
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };
      const input = { eventId: 'event-1' };

      await expect(
        calendarWriteTools.delete_calendar_event.execute!(input, context)
      ).rejects.toThrow('User authentication required');
    });

    it('returns error when event not found', async () => {
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(null);
      const input = { eventId: 'non-existent' };

      const result = await calendarWriteTools.delete_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'non-existent event',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });
    });

    it('returns error when user is not the creator', async () => {
      const event = createMockEvent({ createdById: 'other-user' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      const input = { eventId: 'event-1' };

      const result = await calendarWriteTools.delete_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user is not event creator',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'user is not event creator',
        should: 'include creator error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('creator'),
        expected: true,
      });
    });

    it('soft deletes event when user is creator', async () => {
      const event = createMockEvent({ createdById: 'user-123' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ userId: 'user-123' }]),
        }),
      });
      (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      });

      const input = { eventId: 'event-1' };

      const result = await calendarWriteTools.delete_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user is event creator',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'successful deletion',
        should: 'return event title in data',
        actual: (result as { data: { title: string } }).data.title,
        expected: 'Test Event',
      });
    });

    it('broadcasts deletion after soft delete', async () => {
      const event = createMockEvent({ createdById: 'user-123' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ userId: 'user-123' }]),
        }),
      });
      (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      });

      const input = { eventId: 'event-1' };

      await calendarWriteTools.delete_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'successful deletion',
        should: 'broadcast event',
        actual: mockBroadcastCalendarEvent.mock.calls.length,
        expected: 1,
      });

      assert({
        given: 'broadcast call',
        should: 'include deleted operation',
        actual: mockBroadcastCalendarEvent.mock.calls[0][0].operation,
        expected: 'deleted',
      });
    });

    it('writes a cancelled workflow_run for each trigger when deleting a trigger-linked event', async () => {
      const triggerMeta = { isTrigger: true, triggerType: 'agent_execution', triggerId: 'trg-1' };
      const triggerEvent = createMockEvent({
        createdById: 'user-123',
        metadata: triggerMeta,
      });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(triggerEvent);

      // Two select calls fire under this path, in order:
      //   1) attendee lookup for broadcast
      //   2) load triggers for the event so we can write cancelled runs
      let selectCallCount = 0;
      (mockDb.select as ReturnType<typeof vi.fn>).mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return {
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ userId: 'user-123' }]),
            }),
          };
        }
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'trg-1', workflowId: 'wf-1', triggerAt: new Date('2026-01-01T09:00:00Z') },
            ]),
          }),
        };
      });

      // Capture the cancellation insert
      const cancelValuesSpy = vi.fn().mockResolvedValue(undefined);
      (mockDb.insert as ReturnType<typeof vi.fn>) = vi.fn().mockReturnValue({ values: cancelValuesSpy });

      // Soft-delete update path (no trigger writes anymore)
      (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      });

      const input = { eventId: 'event-1' };

      const result = await calendarWriteTools.delete_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'deleting a trigger-linked event',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      // Cancellation insert was called with status='cancelled' rows, one per trigger
      expect(cancelValuesSpy).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            sourceTable: 'calendarTriggers',
            sourceId: 'trg-1',
            workflowId: 'wf-1',
            status: 'cancelled',
          }),
        ])
      );
    });
  });

  describe('rsvp_calendar_event', () => {
    it('has correct tool definition', () => {
      assert({
        given: 'rsvp_calendar_event tool',
        should: 'be defined',
        actual: calendarWriteTools.rsvp_calendar_event !== undefined,
        expected: true,
      });
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };
      const input = { eventId: 'event-1', status: 'ACCEPTED' as const };

      await expect(
        calendarWriteTools.rsvp_calendar_event.execute!(input, context)
      ).rejects.toThrow('User authentication required');
    });

    it('returns error when event not found', async () => {
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(null);
      const input = { eventId: 'non-existent', status: 'ACCEPTED' as const };

      const result = await calendarWriteTools.rsvp_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'non-existent event',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });
    });

    it('returns error when user is not an attendee', async () => {
      const event = createMockEvent();
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.eventAttendees.findFirst = vi.fn().mockResolvedValue(null);
      const input = { eventId: 'event-1', status: 'ACCEPTED' as const };

      const result = await calendarWriteTools.rsvp_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user not an attendee',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'user not an attendee',
        should: 'include attendee error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('attendee'),
        expected: true,
      });
    });

    it('updates RSVP status when user is attendee', async () => {
      const event = createMockEvent();
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.eventAttendees.findFirst = vi.fn().mockResolvedValue({
        id: 'att-1',
        eventId: 'event-1',
        userId: 'user-123',
        status: 'PENDING',
      });
      (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: 'att-1',
              eventId: 'event-1',
              userId: 'user-123',
              status: 'ACCEPTED' as const,
              responseNote: null,
            }]),
          }),
        }),
      });
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ userId: 'user-123' }]),
        }),
      });

      const input = { eventId: 'event-1', status: 'ACCEPTED' as const };

      const result = await calendarWriteTools.rsvp_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user is attendee',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'successful RSVP',
        should: 'return new status',
        actual: (result as { data: { status: string } }).data.status,
        expected: 'ACCEPTED',
      });
    });

    it('broadcasts RSVP update', async () => {
      const event = createMockEvent();
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.eventAttendees.findFirst = vi.fn().mockResolvedValue({
        id: 'att-1',
        eventId: 'event-1',
        userId: 'user-123',
        status: 'PENDING',
      });
      (mockDb.update as ReturnType<typeof vi.fn>).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: 'att-1',
              status: 'DECLINED' as const,
              responseNote: 'Cannot attend',
            }]),
          }),
        }),
      });
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ userId: 'user-123' }]),
        }),
      });

      const input = { eventId: 'event-1', status: 'DECLINED' as const, responseNote: 'Cannot attend' };

      await calendarWriteTools.rsvp_calendar_event.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'successful RSVP',
        should: 'broadcast event',
        actual: mockBroadcastCalendarEvent.mock.calls.length,
        expected: 1,
      });

      assert({
        given: 'broadcast call',
        should: 'include rsvp_updated operation',
        actual: mockBroadcastCalendarEvent.mock.calls[0][0].operation,
        expected: 'rsvp_updated',
      });
    });
  });

  describe('invite_calendar_attendees', () => {
    it('has correct tool definition', () => {
      assert({
        given: 'invite_calendar_attendees tool',
        should: 'be defined',
        actual: calendarWriteTools.invite_calendar_attendees !== undefined,
        expected: true,
      });
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };
      const input = { eventId: 'event-1', userIds: ['user-456'] };

      await expect(
        calendarWriteTools.invite_calendar_attendees.execute!(input, context)
      ).rejects.toThrow('User authentication required');
    });

    it('returns error when event not found', async () => {
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(null);
      const input = { eventId: 'non-existent', userIds: ['user-456'] };

      const result = await calendarWriteTools.invite_calendar_attendees.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'non-existent event',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });
    });

    it('returns error when user is not the creator', async () => {
      const event = createMockEvent({ createdById: 'other-user' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      const input = { eventId: 'event-1', userIds: ['user-456'] };

      const result = await calendarWriteTools.invite_calendar_attendees.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user is not event creator',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'user is not event creator',
        should: 'include creator error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('creator'),
        expected: true,
      });
    });

    it('returns error when event is PRIVATE', async () => {
      const event = createMockEvent({ createdById: 'user-123', visibility: 'PRIVATE' as const });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      const input = { eventId: 'event-1', userIds: ['user-456'] };

      const result = await calendarWriteTools.invite_calendar_attendees.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'PRIVATE event',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'PRIVATE event',
        should: 'include private error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('private'),
        expected: true,
      });
    });

    it('returns error when attendees are not drive members', async () => {
      const event = createMockEvent({ createdById: 'user-123', driveId: 'drive-1' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockGetAllMemberUserIdsForEvent.mockResolvedValue(new Set(['user-123', 'user-456']));
      const input = { eventId: 'event-1', userIds: ['non-member'] };

      const result = await calendarWriteTools.invite_calendar_attendees.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'non-drive-member attendee',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'non-drive-member attendee',
        should: 'include member error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('member'),
        expected: true,
      });
    });

    it('adds attendees when user is creator', async () => {
      const event = createMockEvent({ createdById: 'user-123', driveId: null });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      // Mock existing attendees query
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      });
      (mockDb.insert as ReturnType<typeof vi.fn>).mockReturnValue({
        values: vi.fn().mockResolvedValue(undefined),
      });

      const input = { eventId: 'event-1', userIds: ['user-456', 'user-789'] };

      const result = await calendarWriteTools.invite_calendar_attendees.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user is creator with valid attendees',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'successful invite',
        should: 'return count of invited users',
        actual: (result as { data: { newlyInvited: number } }).data.newlyInvited,
        expected: 2,
      });
    });

    it('skips already existing attendees', async () => {
      const event = createMockEvent({ createdById: 'user-123', driveId: null });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      // User-456 is already an attendee
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ userId: 'user-456' }]),
        }),
      });
      (mockDb.insert as ReturnType<typeof vi.fn>).mockReturnValue({
        values: vi.fn().mockResolvedValue(undefined),
      });

      const input = { eventId: 'event-1', userIds: ['user-456', 'user-789'] };

      const result = await calendarWriteTools.invite_calendar_attendees.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'some users already attendees',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'one existing and one new attendee',
        should: 'return newlyInvited count of 1',
        actual: (result as { data: { newlyInvited: number } }).data.newlyInvited,
        expected: 1,
      });

      assert({
        given: 'one existing attendee',
        should: 'return skippedExisting count of 1',
        actual: (result as { data: { skippedExisting: number } }).data.skippedExisting,
        expected: 1,
      });
    });
  });

  describe('remove_calendar_attendee', () => {
    it('has correct tool definition', () => {
      assert({
        given: 'remove_calendar_attendee tool',
        should: 'be defined',
        actual: calendarWriteTools.remove_calendar_attendee !== undefined,
        expected: true,
      });
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };
      const input = { eventId: 'event-1' };

      await expect(
        calendarWriteTools.remove_calendar_attendee.execute!(input, context)
      ).rejects.toThrow('User authentication required');
    });

    it('returns error when event not found', async () => {
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(null);
      const input = { eventId: 'non-existent' };

      const result = await calendarWriteTools.remove_calendar_attendee.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'non-existent event',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });
    });

    it('returns error when non-creator tries to remove another user', async () => {
      const event = createMockEvent({ createdById: 'other-user' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      const input = { eventId: 'event-1', targetUserId: 'user-456' };

      const result = await calendarWriteTools.remove_calendar_attendee.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'non-creator trying to remove another user',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'non-creator trying to remove another user',
        should: 'include creator error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('creator'),
        expected: true,
      });
    });

    it('returns error when target is not an attendee', async () => {
      const event = createMockEvent({ createdById: 'user-123' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.eventAttendees.findFirst = vi.fn().mockResolvedValue(null);
      const input = { eventId: 'event-1', targetUserId: 'user-456' };

      const result = await calendarWriteTools.remove_calendar_attendee.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'target not an attendee',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'target not an attendee',
        should: 'include attendee error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('attendee'),
        expected: true,
      });
    });

    it('returns error when trying to remove organizer', async () => {
      const event = createMockEvent({ createdById: 'user-123' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.eventAttendees.findFirst = vi.fn().mockResolvedValue({
        id: 'att-1',
        eventId: 'event-1',
        userId: 'user-456',
        isOrganizer: true,
      });
      const input = { eventId: 'event-1', targetUserId: 'user-456' };

      const result = await calendarWriteTools.remove_calendar_attendee.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'trying to remove organizer',
        should: 'return error',
        actual: (result as { success: boolean }).success,
        expected: false,
      });

      assert({
        given: 'trying to remove organizer',
        should: 'include organizer error',
        actual: (result as { error?: string }).error?.toLowerCase().includes('organizer'),
        expected: true,
      });
    });

    it('removes attendee when user is creator', async () => {
      const event = createMockEvent({ createdById: 'user-123' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.eventAttendees.findFirst = vi.fn().mockResolvedValue({
        id: 'att-1',
        eventId: 'event-1',
        userId: 'user-456',
        isOrganizer: false,
      });
      (mockDb.delete as ReturnType<typeof vi.fn>).mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });

      const input = { eventId: 'event-1', targetUserId: 'user-456' };

      const result = await calendarWriteTools.remove_calendar_attendee.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'creator removing attendee',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'successful removal',
        should: 'return removed user id',
        actual: (result as { data: { removedUserId: string } }).data.removedUserId,
        expected: 'user-456',
      });
    });

    it('allows user to remove themselves', async () => {
      const event = createMockEvent({ createdById: 'other-user' });
      mockDb.query.calendarEvents.findFirst = vi.fn().mockResolvedValue(event);
      mockDb.query.eventAttendees.findFirst = vi.fn().mockResolvedValue({
        id: 'att-1',
        eventId: 'event-1',
        userId: 'user-123',
        isOrganizer: false,
      });
      (mockDb.delete as ReturnType<typeof vi.fn>).mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });

      const input = { eventId: 'event-1' }; // No targetUserId = remove self

      const result = await calendarWriteTools.remove_calendar_attendee.execute!(
        input,
        createAuthContext()
      );

      assert({
        given: 'user removing themselves',
        should: 'return success',
        actual: (result as { success: boolean }).success,
        expected: true,
      });

      assert({
        given: 'self removal',
        should: 'include self in summary',
        actual: (result as { summary: string }).summary.toLowerCase().includes('you'),
        expected: true,
      });
    });
  });
});
