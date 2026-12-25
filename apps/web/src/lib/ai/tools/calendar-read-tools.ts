import { tool } from 'ai';
import { z } from 'zod';
import { db } from '@pagespace/db/db'
import { decryptField } from '@pagespace/lib/encryption/field-crypto'
import { eq, and, or, gte, lte, inArray, isNull, isNotNull, desc } from '@pagespace/db/operators'
import { calendarEvents, calendarEventDrives, eventAttendees } from '@pagespace/db/schema/calendar'
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import type { CalendarTriggerMetadata } from '@pagespace/db/schema/calendar-triggers';
import { isUserDriveMember, getDriveIdsForUser } from '@pagespace/lib/permissions/permissions';
import { isUserMemberOfAnyEventDrive, listEventDrives, getAllDriveIdsForEvent } from '@pagespace/lib/services/calendar-event-drive-service';
import type { ToolExecutionContext } from '../core/types';
import { driveDeniedByAppToken, driveReadableByModel, drivesOfActingAgent, filterDriveIdsByAppTokenScope, resolveActingAgentId, toolActor } from './actor-permissions';
import { agentIsInDrive, eventsOpenToAgent, hideHomeDrives, isClosedToKey, isOwnRunEvent, missesPersonalEvents, PERSONAL_EVENTS_NOTE, viewableInCalendar } from './calendar-agent-drives';
import { normalizeTimezone, getTimezoneOffsetMinutes, formatDateInTimezone, isNaiveISODatetime, parseNaiveDatetimeInTimezone } from '../core/timestamp-utils';
import { hideEventLinks } from '@/lib/calendar/hide-event-links';
import { expandRecurringEvents } from '../../workflows/recurrence-utils';
import { checkActorDriveAuthentication } from '@pagespace/lib/permissions/actor-authentication';
import { modelContextName } from '../core/model-context-name';

/**
 * Check if user can access an event based on visibility rules
 */
async function canAccessEvent(
  userId: string,
  event: typeof calendarEvents.$inferSelect,
  context: ToolExecutionContext
): Promise<boolean> {
  const actor = toolActor(context);
  // SEC-2/3: an org drive's event is that org's content, whoever created or attends it.
  if (event.driveId && !(await checkActorDriveAuthentication(actor, event.driveId)).allowed) return false;
  // POL-8, and BYOK (ADR 0009 I6): the event's content is its HOME drive's, so that drive's org judges the model (and
  // refuses a run on the person's own key) even when the event is reached through a drive it was shared into.
  if (context && event.driveId && !(await driveReadableByModel(context, event.driveId))) return false;
  // A scoped MCP token must have access to at least one of the event's drives
  // (home drive + any shared drives). Check all drives so tokens scoped to a
  // shared drive can still reach the event.
  if (context && event.driveId) {
    const allDriveIds = await getAllDriveIdsForEvent(event.id);
    const accessible = await filterDriveIdsByAppTokenScope(context, allDriveIds);
    if (accessible.length === 0) return false;
  }
  // A drive-limited key has no identity power over the owner's PERSONAL
  // (drive-less) events — it belongs to a workspace, not to all of you.
  if (context && isClosedToKey(context, event)) return false;

  // Creator always has access
  if (event.createdById === userId) {
    return true;
  }

  // Check if user is an attendee
  const attendee = await db.query.eventAttendees.findFirst({
    where: and(
      eq(eventAttendees.eventId, event.id),
      eq(eventAttendees.userId, userId)
    ),
  });
  if (attendee) {
    return true;
  }

  // Check membership in home drive OR any shared drive for DRIVE-visible events
  if (event.visibility === 'DRIVE') {
    if (!isOwnRunEvent(context, event) && (await resolveActingAgentId(context))) {
      // One drive must hold both the agent and the person.
      const own = await drivesOfActingAgent(context, await getAllDriveIdsForEvent(event.id));
      return (await Promise.all(own.map((id) => isUserDriveMember(actor, id)))).includes(true);
    }
    return isUserMemberOfAnyEventDrive(actor, event);
  }

  return false;
}

/** The drives an answer may name: those the person can open, unlisted ones included, and a page agent is in too. */
const openDriveIds = async (context: ToolExecutionContext) =>
  drivesOfActingAgent(context, await filterDriveIdsByAppTokenScope(
    context,
    await getDriveIdsForUser(toolActor(context), { includeUnlisted: true }),
  ));

/**
 * Format event for AI response
 */
async function formatEventForResponse(event: {
  id: string;
  title: string;
  description: string | null;
  location: string | null;
  startAt: Date;
  endAt: Date;
  allDay: boolean;
  timezone: string;
  visibility: string;
  color: string | null;
  recurrenceRule: unknown;
  metadata?: unknown;
  driveId?: string | null;
  createdById: string;
  createdBy?: { id: string; name: string | null; image: string | null; accountType?: string | null } | null;
  attendees?: Array<{
    id: string;
    status: string;
    isOrganizer: boolean;
    isOptional: boolean;
    user: { id: string; name: string | null; image: string | null; accountType?: string | null } | null;
  }>;
  page?: { id: string; title: string; type: string } | null;
  drive?: { id: string; name: string; slug: string } | null;
}, timezone?: string, triggerInfo?: TriggerInfo | null) {
  const displayTz = timezone ?? event.timezone;
  // Decrypt PII at the edge (GDPR #965) so creator/attendee names are plaintext
  // (legacy plaintext passes through unchanged).
  // A name entering model context: an AI agent account's is labelled (Agent Signup 2c).
  const createdByName = event.createdBy
    ? modelContextName(await decryptField(event.createdBy.name), event.createdBy.accountType)
    : null;
  const decryptedAttendees = event.attendees
    ? await Promise.all(event.attendees.map(async (a) => ({
        userId: a.user?.id,
        name: modelContextName(await decryptField(a.user?.name), a.user?.accountType),
        status: a.status,
        isOrganizer: a.isOrganizer,
        isOptional: a.isOptional,
      })))
    : undefined;
  return {
    id: event.id,
    title: event.title,
    description: event.description,
    location: event.location,
    startAt: event.startAt.toISOString(),
    endAt: event.endAt.toISOString(),
    localStart: formatDateInTimezone(event.startAt, displayTz),
    localEnd: formatDateInTimezone(event.endAt, displayTz),
    allDay: event.allDay,
    timezone: event.timezone,
    visibility: event.visibility,
    color: event.color,
    recurrenceRule: event.recurrenceRule,
    driveId: event.driveId,
    createdById: event.createdById,
    ...(event.createdBy && {
      createdBy: {
        id: event.createdBy.id,
        name: createdByName,
      },
    }),
    ...(decryptedAttendees && {
      attendees: decryptedAttendees,
    }),
    ...(event.page && {
      linkedPage: {
        id: event.page.id,
        title: event.page.title,
        type: event.page.type,
      },
    }),
    ...(event.drive && {
      drive: {
        id: event.drive.id,
        name: event.drive.name,
        slug: event.drive.slug,
      },
    }),
    ...(triggerInfo && {
      scheduledWork: {
        triggerId: triggerInfo.triggerId,
        status: triggerInfo.status,
      },
    }),
  };
}

type TriggerInfo = { status: string; triggerId: string };
type TriggerRow = { id: string; day: string; latestRunStatus: string | null; latestRunAt: Date | null };

/** A repeating event has at most one occurrence, and so one trigger, per UTC day; its exceptions are kept the same way. */
const utcDay = (date: Date) => date.toISOString().slice(0, 10);

/** The latest run among these triggers, or pending when none has run. */
function latestTriggerInfo(rows: TriggerRow[]): TriggerInfo | undefined {
  if (rows.length === 0) return undefined;
  const latest = rows.reduce((best, row) => ((row.latestRunAt?.getTime() ?? 0) > (best.latestRunAt?.getTime() ?? 0) ? row : best));
  return { status: latest.latestRunStatus ?? 'pending', triggerId: latest.id };
}

/**
 * Batch-fetch the triggers of events that have isTrigger metadata, with each
 * trigger's most recent run (per-fire status lives on workflow_runs, by
 * sourceTable + sourceId). A repeating event has one trigger per occurrence:
 * `forEvent` reports across all of them, `forOccurrence` only the listed day's.
 * Takes events that went through `hideEventLinks`: one whose linked page is closed
 * to the caller has a `pageId` and no `page`, and its triggers are not read.
 */
async function fetchTriggerInfoForEvents(events: Array<{ id: string; metadata?: unknown; pageId: string | null; page: { id: string } | null }>) {
  const triggerEventIds = [...new Set(events
    .filter(e => (e.metadata as CalendarTriggerMetadata | null)?.isTrigger === true && (!e.pageId || e.page))
    .map(e => e.id))];

  const byEvent = new Map<string, TriggerRow[]>();
  if (triggerEventIds.length > 0) {
    const triggers = await db
      .selectDistinctOn([calendarTriggers.id], {
        id: calendarTriggers.id,
        calendarEventId: calendarTriggers.calendarEventId,
        triggerAt: calendarTriggers.triggerAt,
        occurrenceDate: calendarTriggers.occurrenceDate,
        latestRunStatus: workflowRuns.status,
        latestRunAt: workflowRuns.startedAt,
      })
      .from(calendarTriggers)
      .leftJoin(workflowRuns, and(eq(workflowRuns.sourceTable, 'calendarTriggers'), eq(workflowRuns.sourceId, calendarTriggers.id)))
      .where(inArray(calendarTriggers.calendarEventId, triggerEventIds))
      .orderBy(calendarTriggers.id, desc(workflowRuns.startedAt));

    for (const t of triggers) {
      // A trigger made while the event did not repeat carries the epoch instead of an occurrence.
      const day = utcDay(t.occurrenceDate.getTime() === 0 ? t.triggerAt : t.occurrenceDate);
      const rows = byEvent.get(t.calendarEventId) ?? [];
      rows.push({ id: t.id, day, latestRunStatus: t.latestRunStatus, latestRunAt: t.latestRunAt });
      byEvent.set(t.calendarEventId, rows);
    }
  }

  const forEvent = (event: { id: string }) => latestTriggerInfo(byEvent.get(event.id) ?? []);
  const forOccurrence = (event: { id: string; startAt: Date; recurrenceRule: unknown }) =>
    event.recurrenceRule
      ? latestTriggerInfo((byEvent.get(event.id) ?? []).filter((row) => row.day === utcDay(event.startAt)))
      : forEvent(event);
  return { forEvent, forOccurrence };
}

export const calendarReadTools = {
  /**
   * List calendar events in a date range
   */
  list_calendar_events: tool({
    description:
      'List calendar events within a date range. Can query personal calendar, a specific drive calendar, or all accessible calendars. Returns event details including title, time, attendees, and visibility.',
    inputSchema: z.object({
      startDate: z
        .string()
        .describe('Start date for query range (ISO 8601 format, e.g., "2024-01-15" or "2024-01-15T09:00:00Z")'),
      endDate: z
        .string()
        .describe('End date for query range (ISO 8601 format, e.g., "2024-01-20" or "2024-01-20T17:00:00Z")'),
      context: z
        .enum(['user', 'drive'])
        .optional()
        .describe('Query context: "user" for all accessible calendars (default), "drive" for a specific drive calendar'),
      driveId: z
        .string()
        .optional()
        .describe('Drive ID to query (required when context is "drive")'),
      includePersonal: z
        .boolean()
        .optional()
        .describe('Include personal (non-drive) events when context is "user" (default: true)'),
    }),
    execute: async (
      { startDate, endDate, context: contextInput, driveId, includePersonal: includePersonalInput },
      { experimental_context: ctx }
    ) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      // Apply defaults
      const context = contextInput ?? 'user';
      const includePersonal = includePersonalInput ?? true;

      try {
        const listTz = (ctx as ToolExecutionContext)?.timezone;
        const parsedStartDate = isNaiveISODatetime(startDate) && listTz
          ? parseNaiveDatetimeInTimezone(startDate, listTz)
          : new Date(startDate);
        const parsedEndDate = isNaiveISODatetime(endDate) && listTz
          ? parseNaiveDatetimeInTimezone(endDate, listTz)
          : new Date(endDate);

        if (isNaN(parsedStartDate.getTime()) || isNaN(parsedEndDate.getTime())) {
          return {
            success: false,
            error: 'Invalid date format. Use ISO 8601 format (e.g., "2024-01-15" or "2024-01-15T09:00:00Z").',
          };
        }

        if (parsedEndDate <= parsedStartDate) {
          return {
            success: false,
            error: 'End date must be after start date.',
          };
        }

        if (context === 'drive') {
          if (!driveId) {
            return {
              success: false,
              error: 'driveId is required when context is "drive".',
            };
          }

          if (!(await agentIsInDrive(ctx as ToolExecutionContext, driveId))) {
            return { success: false, error: 'Drive not found.' };
          }
          if (await driveDeniedByAppToken(ctx as ToolExecutionContext, driveId, 'view')) {
            return { success: false, error: 'This token does not have access to this drive.' };
          }

          const canView = await isUserDriveMember(toolActor(ctx as ToolExecutionContext), driveId);
          if (!canView) {
            return {
              success: false,
              error: 'You do not have access to this drive.',
            };
          }

          // Event IDs shared into this drive via the junction table (DRIVE visibility only)
          const sharedRows = await db
            .select({ eventId: calendarEventDrives.eventId })
            .from(calendarEventDrives)
            .where(eq(calendarEventDrives.driveId, driveId));
          const sharedEventIds = sharedRows.map((r) => r.eventId);

          // Event IDs where user is an attendee (for ATTENDEES_ONLY events in this drive)
          const attendeeEventsInDrive = await db
            .select({ eventId: eventAttendees.eventId })
            .from(eventAttendees)
            .innerJoin(calendarEvents, eq(calendarEvents.id, eventAttendees.eventId))
            .where(
              and(
                eq(eventAttendees.userId, userId),
                or(
                  eq(calendarEvents.driveId, driveId),
                  sharedEventIds.length > 0
                    ? inArray(calendarEvents.id, sharedEventIds)
                    : eq(calendarEvents.id, '__never_match__')
                )
              )
            );
          const attendeeEventIdsInDrive = attendeeEventsInDrive.map((e) => e.eventId);

          // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
          const events = await db.query.calendarEvents.findMany({
            where: and(
              or(
                eq(calendarEvents.driveId, driveId),
                sharedEventIds.length > 0
                  ? inArray(calendarEvents.id, sharedEventIds)
                  : eq(calendarEvents.id, '__never_match__')
              ),
              eq(calendarEvents.isTrashed, false),
              or(
                and(
                  lte(calendarEvents.startAt, parsedEndDate),
                  gte(calendarEvents.endAt, parsedStartDate),
                ),
                and(
                  isNotNull(calendarEvents.recurrenceRule),
                  lte(calendarEvents.startAt, parsedEndDate),
                ),
              ),
              or(
                eq(calendarEvents.visibility, 'DRIVE'),
                and(
                  eq(calendarEvents.visibility, 'PRIVATE'),
                  eq(calendarEvents.createdById, userId)
                ),
                and(
                  eq(calendarEvents.visibility, 'ATTENDEES_ONLY'),
                  or(
                    eq(calendarEvents.createdById, userId),
                    attendeeEventIdsInDrive.length > 0
                      ? inArray(calendarEvents.id, attendeeEventIdsInDrive)
                      : eq(calendarEvents.id, '__never_match__')
                  )
                )
              )
            ),
            with: {
              createdBy: {
                columns: { id: true, name: true, image: true, accountType: true },
              },
              attendees: {
                with: {
                  user: {
                    columns: { id: true, name: true, image: true, accountType: true },
                  },
                },
              },
              page: {
                columns: { id: true, title: true, type: true },
              },
            },
            orderBy: [desc(calendarEvents.startAt)],
          });

          // POL-8, and BYOK (ADR 0009 I6): an event shared INTO this drive is still its home drive's content, so that
          // drive's org judges the model (and refuses a run on the person's own key), as get_calendar_event does.
          const homeDriveIds = [...new Set(events.map((e) => e.driveId).filter((id): id is string => !!id && id !== driveId))];
          const readableHomes = new Set(
            (await Promise.all(homeDriveIds.map(async (id) => ((await driveReadableByModel(ctx as ToolExecutionContext, id)) ? id : null)))).filter((id): id is string => id !== null),
          );
          const readableEvents = events.filter((e) => !e.driveId || e.driveId === driveId || readableHomes.has(e.driveId));

          const userTz = (ctx as ToolExecutionContext)?.timezone;
          const shownEvents = await hideEventLinks(readableEvents, viewableInCalendar(ctx as ToolExecutionContext));
          const expandedEvents = expandRecurringEvents(await hideHomeDrives(ctx as ToolExecutionContext, shownEvents), parsedStartDate, parsedEndDate);
          const triggerInfo = await fetchTriggerInfoForEvents(expandedEvents);
          const formattedEvents = await Promise.all(expandedEvents.map((e) => formatEventForResponse(e, userTz, triggerInfo.forOccurrence(e))));

          return {
            success: true,
            data: { events: formattedEvents },
            summary: `Found ${formattedEvents.length} event${formattedEvents.length === 1 ? '' : 's'} in drive calendar from ${startDate} to ${endDate}`,
            stats: {
              eventCount: formattedEvents.length,
              dateRange: { start: startDate, end: endDate },
              context: 'drive',
              driveId,
            },
            nextSteps:
              events.length > 0
                ? [
                    'Use get_calendar_event to see full details of a specific event',
                    'Use create_calendar_event to schedule new meetings',
                  ]
                : ['Use create_calendar_event to schedule a new event'],
          };
        }

        // User context: aggregate events from all sources. Ceiling a scoped MCP
        // token to its allowed drives (no-op for unscoped callers).
        const driveIds = await drivesOfActingAgent(
          ctx as ToolExecutionContext,
          await filterDriveIdsByAppTokenScope(ctx as ToolExecutionContext, await getDriveIdsForUser(toolActor(ctx as ToolExecutionContext))),
        );
        const conditions = [];
        const personalMissed = await missesPersonalEvents(ctx as ToolExecutionContext);
        const personalNote = personalMissed && { note: PERSONAL_EVENTS_NOTE };

        // Personal events
        if (includePersonal && !personalMissed) {
          conditions.push(
            and(isNull(calendarEvents.driveId), eq(calendarEvents.createdById, userId))
          );
        }

        // Drive events with DRIVE visibility (home drive or shared into user's drives)
        if (driveIds.length > 0) {
          // Events shared into any of the user's drives via junction table
          const sharedEventRows = await db
            .select({ eventId: calendarEventDrives.eventId })
            .from(calendarEventDrives)
            .where(inArray(calendarEventDrives.driveId, driveIds));
          const sharedEventIds = sharedEventRows.map((r) => r.eventId);

          conditions.push(
            and(
              or(
                inArray(calendarEvents.driveId, driveIds),
                sharedEventIds.length > 0
                  ? inArray(calendarEvents.id, sharedEventIds)
                  : eq(calendarEvents.id, '__never_match__')
              ),
              eq(calendarEvents.visibility, 'DRIVE')
            )
          );
        }

        // Events where user is an attendee
        const attendeeEvents = await db
          .select({ eventId: eventAttendees.eventId })
          .from(eventAttendees)
          .where(eq(eventAttendees.userId, userId));

        const attendeeEventIds = attendeeEvents.map((e) => e.eventId);
        if (attendeeEventIds.length > 0) {
          conditions.push(inArray(calendarEvents.id, attendeeEventIds));
        }

        if (conditions.length === 0) {
          return {
            success: true,
            data: { events: [] },
            summary: 'No calendar events found in the specified date range.',
            stats: {
              eventCount: 0,
              dateRange: { start: startDate, end: endDate },
              context: 'user',
            },
            ...personalNote,
            nextSteps: ['Use create_calendar_event to schedule a new event'],
          };
        }

        // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
        const found = await db.query.calendarEvents.findMany({
          where: and(
            or(...conditions),
            eq(calendarEvents.isTrashed, false),
            or(
              and(
                lte(calendarEvents.startAt, parsedEndDate),
                gte(calendarEvents.endAt, parsedStartDate),
              ),
              and(
                isNotNull(calendarEvents.recurrenceRule),
                lte(calendarEvents.startAt, parsedEndDate),
              ),
            ),
          ),
          with: {
            createdBy: {
              columns: { id: true, name: true, image: true, accountType: true },
            },
            attendees: {
              with: {
                user: {
                  columns: { id: true, name: true, image: true, accountType: true },
                },
              },
            },
            page: {
              columns: { id: true, title: true, type: true },
            },
            drive: {
              columns: { id: true, name: true, slug: true },
            },
          },
          orderBy: [desc(calendarEvents.startAt)],
        });
        const events = await eventsOpenToAgent(ctx as ToolExecutionContext, found, personalMissed);

        // Final ceiling: drop any drive-tied event outside a scoped MCP token's
        // drives or its own role's view access (e.g. reached via the attendee
        // branch). No-op for unscoped callers; personal events (no driveId) are
        // unaffected.
        const eventDriveIds = Array.from(new Set(events.map((e) => e.driveId).filter((id): id is string => !!id)));
        const allowedEventDriveIds = new Set(
          await filterDriveIdsByAppTokenScope(ctx as ToolExecutionContext, eventDriveIds),
        );
        const scopedEvents = events.filter((e) => !e.driveId || allowedEventDriveIds.has(e.driveId));
        const shownEvents = await hideEventLinks(
          scopedEvents,
          viewableInCalendar(ctx as ToolExecutionContext),
          await openDriveIds(ctx as ToolExecutionContext),
        );
        const expandedScopedEvents = expandRecurringEvents(await hideHomeDrives(ctx as ToolExecutionContext, shownEvents), parsedStartDate, parsedEndDate);

        const userTzForList = (ctx as ToolExecutionContext)?.timezone;
        const triggerInfo = await fetchTriggerInfoForEvents(expandedScopedEvents);
        const formattedEvents = await Promise.all(expandedScopedEvents.map((e) => formatEventForResponse(e, userTzForList, triggerInfo.forOccurrence(e))));

        return {
          success: true,
          data: { events: formattedEvents },
          summary: `Found ${formattedEvents.length} event${formattedEvents.length === 1 ? '' : 's'} from ${startDate} to ${endDate}`,
          stats: {
            eventCount: formattedEvents.length,
            dateRange: { start: startDate, end: endDate },
            context: 'user',
            includedDrives: driveIds.length,
            includePersonal: includePersonal && !personalMissed,
          },
          ...personalNote,
          nextSteps:
            formattedEvents.length > 0
              ? [
                  'Use get_calendar_event to see full details of a specific event',
                  'Use create_calendar_event to schedule new meetings',
                ]
              : ['Use create_calendar_event to schedule a new event'],
        };
      } catch (error) {
        console.error('Error listing calendar events:', error);
        throw new Error(
          `Failed to list calendar events: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
  }),

  /**
   * Get a single calendar event by ID
   */
  get_calendar_event: tool({
    description:
      'Get detailed information about a specific calendar event including all attendees and their RSVP status.',
    inputSchema: z.object({
      eventId: z.string().describe('The unique ID of the calendar event'),
      includeAttendees: z
        .boolean()
        .optional()
        .describe('Include attendee list with RSVP status (default: true)'),
    }),
    execute: async ({ eventId, includeAttendees: includeAttendeesInput }, { experimental_context: ctx }) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      // Apply defaults
      const includeAttendees = includeAttendeesInput ?? true;

      try {
        const event = await db.query.calendarEvents.findFirst({
          where: and(
            eq(calendarEvents.id, eventId),
            eq(calendarEvents.isTrashed, false)
          ),
          with: {
            createdBy: {
              columns: { id: true, name: true, image: true, accountType: true },
            },
            ...(includeAttendees && {
              attendees: {
                with: {
                  user: {
                    columns: { id: true, name: true, image: true, accountType: true },
                  },
                },
              },
            }),
            page: {
              columns: { id: true, title: true, type: true },
            },
            drive: {
              columns: { id: true, name: true, slug: true },
            },
          },
        });

        if (!event || (await eventsOpenToAgent(ctx as ToolExecutionContext, [event])).length === 0) {
          return {
            success: false,
            error: 'Event not found.',
          };
        }

        // Check access
        const hasAccess = await canAccessEvent(userId, event, ctx as ToolExecutionContext);
        if (!hasAccess) {
          return {
            success: false,
            error: 'You do not have permission to view this event.',
          };
        }

        const [shownEvent] = await hideHomeDrives(ctx as ToolExecutionContext, await hideEventLinks(
          [event],
          viewableInCalendar(ctx as ToolExecutionContext),
          await openDriveIds(ctx as ToolExecutionContext),
        ));
        const triggerInfo = await fetchTriggerInfoForEvents([shownEvent]);
        const formatted = await formatEventForResponse(shownEvent as Parameters<typeof formatEventForResponse>[0], (ctx as ToolExecutionContext)?.timezone, triggerInfo.forEvent(shownEvent));

        // Calculate RSVP summary if attendees included
        let rsvpSummary: Record<string, number> | undefined;
        if (includeAttendees && event.attendees) {
          rsvpSummary = event.attendees.reduce(
            (acc, a) => {
              acc[a.status] = (acc[a.status] || 0) + 1;
              return acc;
            },
            {} as Record<string, number>
          );
        }

        return {
          success: true,
          data: { event: formatted },
          summary: `Event "${event.title}" on ${formatDateInTimezone(event.startAt, (ctx as ToolExecutionContext)?.timezone ?? event.timezone)}`,
          stats: {
            attendeeCount: event.attendees?.length ?? 0,
            ...(rsvpSummary && { rsvpSummary }),
          },
          nextSteps: [
            'Use update_calendar_event to modify event details',
            'Use rsvp_calendar_event to update your attendance status',
            'Use invite_calendar_attendees to add more participants',
          ],
        };
      } catch (error) {
        console.error('Error getting calendar event:', error);
        throw new Error(
          `Failed to get calendar event: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
  }),

  /**
   * Check availability and find free time slots
   */
  check_calendar_availability: tool({
    description:
      'Find available time slots within a date range. Analyzes existing events to identify free periods of the requested duration.',
    inputSchema: z.object({
      startDate: z
        .string()
        .describe('Start date for availability check (ISO 8601 format)'),
      endDate: z.string().describe('End date for availability check (ISO 8601 format)'),
      durationMinutes: z
        .number()
        .int()
        .min(15)
        .max(480)
        .describe('Required duration in minutes (15-480)'),
      driveId: z
        .string()
        .optional()
        .describe('Optional drive ID to check availability for drive events'),
      workingHoursStart: z
        .number()
        .int()
        .min(0)
        .max(23)
        .optional()
        .describe('Start of working hours (0-23, default 9)'),
      workingHoursEnd: z
        .number()
        .int()
        .min(0)
        .max(23)
        .optional()
        .describe('End of working hours (0-23, default 17)'),
    }),
    execute: async (
      { startDate, endDate, durationMinutes, driveId, workingHoursStart: workingHoursStartInput, workingHoursEnd: workingHoursEndInput },
      { experimental_context: ctx }
    ) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      // Apply defaults
      const workingHoursStart = workingHoursStartInput ?? 9;
      const workingHoursEnd = workingHoursEndInput ?? 17;

      try {
        const availTz = (ctx as ToolExecutionContext)?.timezone;
        const parsedStartDate = isNaiveISODatetime(startDate) && availTz
          ? parseNaiveDatetimeInTimezone(startDate, availTz)
          : new Date(startDate);
        const parsedEndDate = isNaiveISODatetime(endDate) && availTz
          ? parseNaiveDatetimeInTimezone(endDate, availTz)
          : new Date(endDate);

        if (isNaN(parsedStartDate.getTime()) || isNaN(parsedEndDate.getTime())) {
          return {
            success: false,
            error: 'Invalid date format. Use ISO 8601 format.',
          };
        }

        if (parsedEndDate <= parsedStartDate) {
          return {
            success: false,
            error: 'End date must be after start date.',
          };
        }

        // Validate drive access if specified
        if (driveId) {
          if (!(await agentIsInDrive(ctx as ToolExecutionContext, driveId))) {
            return { success: false, error: 'Drive not found.' };
          }
          if (await driveDeniedByAppToken(ctx as ToolExecutionContext, driveId, 'view')) {
            return { success: false, error: 'This token does not have access to this drive.' };
          }
          const canView = await isUserDriveMember(toolActor(ctx as ToolExecutionContext), driveId);
          if (!canView) {
            return {
              success: false,
              error: 'You do not have access to this drive.',
            };
          }
        }

        // Get user's events in the date range. Ceiling a scoped MCP token to its
        // allowed drives (no-op for unscoped callers).
        const driveIds = await drivesOfActingAgent(
          ctx as ToolExecutionContext,
          await filterDriveIdsByAppTokenScope(
            ctx as ToolExecutionContext,
            driveId ? [driveId] : await getDriveIdsForUser(toolActor(ctx as ToolExecutionContext)),
          ),
        );
        const conditions = [];
        const personalMissed = await missesPersonalEvents(ctx as ToolExecutionContext);

        // Personal events (user is creator, no drive)
        conditions.push(
          and(isNull(calendarEvents.driveId), eq(calendarEvents.createdById, userId))
        );

        // Events where user is the creator (any visibility, any drive)
        conditions.push(eq(calendarEvents.createdById, userId));

        // Drive events with DRIVE visibility (home drive or shared into user's drives)
        if (driveIds.length > 0) {
          const sharedBusyRows = await db
            .select({ eventId: calendarEventDrives.eventId })
            .from(calendarEventDrives)
            .where(inArray(calendarEventDrives.driveId, driveIds));
          const sharedBusyIds = sharedBusyRows.map((r) => r.eventId);

          conditions.push(
            and(
              or(
                inArray(calendarEvents.driveId, driveIds),
                sharedBusyIds.length > 0
                  ? inArray(calendarEvents.id, sharedBusyIds)
                  : eq(calendarEvents.id, '__never_match__')
              ),
              eq(calendarEvents.visibility, 'DRIVE')
            )
          );
        }

        // Events where user is an attendee (visible regardless of visibility setting)
        const attendeeEvents = await db
          .select({ eventId: eventAttendees.eventId })
          .from(eventAttendees)
          .where(eq(eventAttendees.userId, userId));
        const attendeeEventIds = attendeeEvents.map((e) => e.eventId);
        if (attendeeEventIds.length > 0) {
          conditions.push(inArray(calendarEvents.id, attendeeEventIds));
        }

        // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
        const found = await db.query.calendarEvents.findMany({
          where: and(
            or(...conditions),
            eq(calendarEvents.isTrashed, false),
            lte(calendarEvents.startAt, parsedEndDate),
            gte(calendarEvents.endAt, parsedStartDate)
          ),
          columns: {
            id: true,
            title: true,
            startAt: true,
            endAt: true,
            allDay: true,
            driveId: true,
          },
          orderBy: [calendarEvents.startAt],
        });
        const events = await eventsOpenToAgent(ctx as ToolExecutionContext, found, personalMissed);

        // Final ceiling: a scoped MCP token must not learn the timing of
        // out-of-scope drive events — or events in drives its role cannot view —
        // via the creator/attendee branches above (no-op for unscoped callers;
        // personal events have no driveId).
        const busyEventDriveIds = Array.from(new Set(events.map((e) => e.driveId).filter((id): id is string => !!id)));
        const allowedBusyDriveIds = new Set(
          await filterDriveIdsByAppTokenScope(ctx as ToolExecutionContext, busyEventDriveIds),
        );
        const scopedEvents = events.filter((e) => !e.driveId || allowedBusyDriveIds.has(e.driveId));

        // Find free slots using user's timezone for working hour boundaries
        const userTz = normalizeTimezone((ctx as ToolExecutionContext)?.timezone);
        const durationMs = durationMinutes * 60 * 1000;
        const freeSlots: Array<{ start: string; end: string; durationMinutes: number }> = [];

        // Create busy intervals from events
        const busyIntervals = scopedEvents.map((e) => ({
          start: e.startAt.getTime(),
          end: e.endAt.getTime(),
        }));

        // Merge overlapping busy intervals
        busyIntervals.sort((a, b) => a.start - b.start);
        const mergedBusy: Array<{ start: number; end: number }> = [];
        for (const interval of busyIntervals) {
          const last = mergedBusy[mergedBusy.length - 1];
          if (last && interval.start <= last.end) {
            last.end = Math.max(last.end, interval.end);
          } else {
            mergedBusy.push({ ...interval });
          }
        }

        // Helper: get the UTC time representing a specific hour on the calendar day
        // that `refDate` falls on in the user's timezone.
        // Uses two-pass offset resolution (same as getStartOfTodayInTimezone) so that
        // DST boundaries don't produce an incorrect UTC instant.
        function getHourInUserTz(refDate: Date, hour: number): Date {
          const fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: userTz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          });
          const parts = fmt.formatToParts(refDate);
          const y = parseInt(parts.find(p => p.type === 'year')?.value ?? '0', 10);
          const m = parseInt(parts.find(p => p.type === 'month')?.value ?? '0', 10);
          const d = parseInt(parts.find(p => p.type === 'day')?.value ?? '0', 10);
          const naiveUtcMs = Date.UTC(y, m - 1, d, hour, 0, 0, 0);

          // Pass 1: compute offset at the naive UTC point
          const offsetMs1 = getTimezoneOffsetMinutes(userTz, new Date(naiveUtcMs)) * 60 * 1000;
          const candidate = new Date(naiveUtcMs - offsetMs1);

          // Pass 2: recompute offset at the candidate; if DST shifted, use the corrected value
          const offsetMs2 = getTimezoneOffsetMinutes(userTz, candidate) * 60 * 1000;
          return new Date(naiveUtcMs - offsetMs2);
        }

        // Iterate through each day in the range (using timezone-aware day boundaries)
        let cursor = getHourInUserTz(parsedStartDate, 0); // midnight of first day in user's tz

        while (cursor.getTime() < parsedEndDate.getTime()) {
          const dayStart = getHourInUserTz(cursor, workingHoursStart);
          const dayEnd = getHourInUserTz(cursor, workingHoursEnd);

          // Clamp to query range
          const effectiveStart = Math.max(dayStart.getTime(), parsedStartDate.getTime());
          const effectiveEnd = Math.min(dayEnd.getTime(), parsedEndDate.getTime());

          if (effectiveStart < effectiveEnd) {
            // Find free slots within this day's working hours
            let slotStart = effectiveStart;

            for (const busy of mergedBusy) {
              if (busy.start >= effectiveEnd) break;
              if (busy.end <= effectiveStart) continue;

              // Check for gap before this busy period
              const gapEnd = Math.min(busy.start, effectiveEnd);
              if (gapEnd - slotStart >= durationMs) {
                freeSlots.push({
                  start: new Date(slotStart).toISOString(),
                  end: new Date(gapEnd).toISOString(),
                  durationMinutes: Math.floor((gapEnd - slotStart) / 60000),
                });
              }
              slotStart = Math.max(slotStart, busy.end);
            }

            // Check for remaining time after last busy period
            if (effectiveEnd - slotStart >= durationMs) {
              freeSlots.push({
                start: new Date(slotStart).toISOString(),
                end: new Date(effectiveEnd).toISOString(),
                durationMinutes: Math.floor((effectiveEnd - slotStart) / 60000),
              });
            }
          }

          // Advance to next day (midnight of next day in user's timezone)
          cursor = getHourInUserTz(new Date(cursor.getTime() + 25 * 60 * 60 * 1000), 0);
        }

        // Limit to reasonable number of slots
        const limitedSlots = freeSlots.slice(0, 20);

        return {
          success: true,
          data: {
            freeSlots: limitedSlots,
            hasMore: freeSlots.length > 20,
          },
          summary:
            limitedSlots.length > 0
              ? `Found ${limitedSlots.length} free slot${limitedSlots.length === 1 ? '' : 's'} of at least ${durationMinutes} minutes between ${startDate} and ${endDate}`
              : `No free slots of ${durationMinutes} minutes found between ${startDate} and ${endDate}`,
          stats: {
            totalFreeSlots: freeSlots.length,
            busyEventsCount: scopedEvents.length,
            requestedDurationMinutes: durationMinutes,
            workingHours: { start: workingHoursStart, end: workingHoursEnd },
          },
          ...(personalMissed && { note: PERSONAL_EVENTS_NOTE }),
          nextSteps:
            limitedSlots.length > 0
              ? ['Use create_calendar_event to schedule an event in one of the free slots']
              : ['Try adjusting the date range or duration', 'Consider checking individual days'],
        };
      } catch (error) {
        console.error('Error checking calendar availability:', error);
        throw new Error(
          `Failed to check availability: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
  }),

  list_event_drives: tool({
    description:
      'List all drives an event is shared with. ' +
      'The home drive (where the event was created) is always listed first with isHome=true. ' +
      'Returns an empty array for personal events (not tied to any drive).',
    inputSchema: z.object({
      eventId: z.string().describe('The ID of the calendar event'),
    }),
    execute: async ({ eventId }, { experimental_context: ctx }) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) throw new Error('Authentication required');

      // Verify event exists and caller has access before exposing drive topology
      const event = await db.query.calendarEvents.findFirst({
        where: and(eq(calendarEvents.id, eventId), eq(calendarEvents.isTrashed, false)),
      });
      if (!event || (await eventsOpenToAgent(ctx as ToolExecutionContext, [event])).length === 0) {
        return { success: false, error: 'Event not found.' };
      }
      const hasAccess = await canAccessEvent(userId, event, ctx as ToolExecutionContext);
      if (!hasAccess) return { success: false, error: 'You do not have access to this event.' };

      const listed = await listEventDrives(eventId);
      const open = new Set(await openDriveIds(ctx as ToolExecutionContext));
      const drives = listed.filter((drive) => open.has(drive.driveId));

      return {
        success: true,
        data: { eventId, drives },
        summary:
          listed.length === 0
            ? 'This is a personal event not shared with any drive.'
            : drives.length === 0
            ? 'You cannot open any drive this event is in.'
            : `Event is visible in ${drives.length} drive(s): ${drives.map((d) => d.driveName).join(', ')}`,
        nextSteps:
          drives.length > 0
            ? [
                'Use share_event_with_drive to share with additional drives',
                'Use unshare_event_from_drive to remove from a shared drive',
              ]
            : [],
      };
    },
  }),
};
