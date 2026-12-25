import { tool } from 'ai';
import { z } from 'zod';
import { db } from '@pagespace/db/db'
import { eq, and, ne, inArray, sql } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core'
import { calendarEvents, eventAttendees } from '@pagespace/db/schema/calendar'
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import type { CalendarTriggerMetadata } from '@pagespace/db/schema/calendar-triggers';
import {
  removeCalendarTrigger,
  resyncCalendarTriggerTimings,
  upsertCalendarTriggerWorkflowInTx,
  validateCalendarAgentTrigger,
} from '@/lib/workflows/calendar-trigger-helpers';
import { RUNS_AS_SAVER_NOTE } from '@/lib/workflows/core/run-definition';
import { AgentTriggerInputError, agentTriggerBaseSchema } from '@/lib/workflows/agent-trigger-shared';
import { isUserDriveMember } from '@pagespace/lib/permissions/permissions';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { getAllMemberUserIdsForEvent, shareEventWithDrive, unshareEventFromDrive } from '@pagespace/lib/services/calendar-event-drive-service';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { broadcastCalendarEvent } from '@/lib/websocket/calendar-events';
import type { ToolExecutionContext } from '../core/types';
import { isChatPageClosed, driveDeniedByAppToken, toolActor } from './actor-permissions';
import { agentIsInDrive, agentMayChangeEvent, agentMayLinkPage, canViewCalendarPage, eventDrivesAdmit, isClosedToKey, isOwnRunEvent, missesPersonalEvents } from './calendar-agent-drives';
import { normalizeTimezone, formatDateInTimezone, parseDateTime } from '../core/timestamp-utils';
import { maskIdentifier } from '@/lib/logging/mask';
import { OrgLapsedError, checkCalendarVisibilityMayLoosen, checkDriveMayLoosen } from '@pagespace/lib/permissions/org-lapse-guard';

const calendarWriteLogger = loggers.ai.child({ module: 'calendar-write-tools' });

/**
 * Check if user can edit an event
 * Returns { canEdit: boolean, reason?: string }
 */
async function canEditEvent(
  userId: string,
  event: typeof calendarEvents.$inferSelect
): Promise<{ canEdit: boolean; reason?: string }> {
  // Check if user is the creator
  if (event.createdById !== userId) {
    return {
      canEdit: false,
      reason: 'Only the event creator can edit this event.',
    };
  }

  return { canEdit: true };
}

/**
 * Get all attendee user IDs for an event
 */
async function getEventAttendeeIds(eventId: string): Promise<string[]> {
  const attendees = await db
    .select({ userId: eventAttendees.userId })
    .from(eventAttendees)
    .where(eq(eventAttendees.eventId, eventId));
  return attendees.map((a) => a.userId);
}

// Recurrence rule schema
const recurrenceRuleSchema = z
  .object({
    frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']),
    interval: z.number().int().min(1).default(1),
    byDay: z.array(z.enum(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])).optional(),
    byMonthDay: z.array(z.number().int().min(1).max(31)).optional(),
    byMonth: z.array(z.number().int().min(1).max(12)).optional(),
    count: z.number().int().min(1).optional(),
    until: z.string().optional(),
  })
  .nullable()
  .optional();

export const calendarWriteTools = {
  /**
   * Create a new calendar event
   */
  create_calendar_event: tool({
    description:
      'Create a new calendar event. Supports natural language dates like "tomorrow at 3pm" or "next Monday 10am" as well as ISO 8601 format. For recurring events, specify the recurrence rule. To schedule an AI agent at a specific time, prefer set_calendar_trigger (dedicated tool with simpler schema). The agentTrigger param here works as a shortcut when creating the event and trigger together.',
    inputSchema: z.object({
      title: z.string().min(1).max(500).describe('Event title'),
      startAt: z
        .string()
        .describe('Start date/time. Accepts ISO 8601 (e.g., "2024-01-15T10:00:00Z") or natural language (e.g., "tomorrow at 3pm", "next Monday 10am")'),
      endAt: z
        .string()
        .describe('End date/time. Accepts ISO 8601 or natural language. If not specified relative to start, defaults to 1 hour after start.'),
      driveId: z
        .string()
        .nullable()
        .optional()
        .describe('Drive ID for drive events. Omit or null for personal calendar events.'),
      description: z.string().max(10000).nullable().optional().describe('Event description'),
      location: z.string().max(1000).nullable().optional().describe('Event location'),
      allDay: z.boolean().optional().describe('Whether this is an all-day event (default: false)'),
      timezone: z.string().optional().describe('Timezone for the event (defaults to user\'s timezone, e.g., "America/New_York")'),
      recurrence: recurrenceRuleSchema.describe('Recurrence rule for repeating events'),
      visibility: z
        .enum(['DRIVE', 'ATTENDEES_ONLY', 'PRIVATE'])
        .optional()
        .describe('Event visibility: DRIVE (default, all drive members), ATTENDEES_ONLY (invited users only), PRIVATE (only you)'),
      color: z.string().optional().describe('Color category (default, meeting, deadline, personal, travel, focus)'),
      attendeeIds: z.array(z.string()).optional().describe('User IDs to invite as attendees'),
      pageId: z.string().nullable().optional().describe('Optional page ID to link this event to'),
      agentTrigger: agentTriggerBaseSchema.optional().describe('Schedule an AI agent to run when this event time arrives. Requires driveId.'),
    }),
    execute: async (
      {
        title,
        startAt,
        endAt,
        driveId,
        description,
        location,
        allDay: allDayInput,
        timezone: timezoneInput,
        recurrence,
        visibility: visibilityInput,
        color: colorInput,
        attendeeIds,
        pageId,
        agentTrigger,
      },
      { experimental_context: ctx }
    ) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      // Get user timezone from execution context for timezone-aware operations
      const userTimezone = (ctx as ToolExecutionContext)?.timezone;

      // Apply defaults - prefer user's timezone over UTC when AI doesn't specify one
      const allDay = allDayInput ?? false;
      const timezone = normalizeTimezone(timezoneInput ?? userTimezone);
      const visibility = visibilityInput ?? 'DRIVE';
      const color = colorInput ?? 'default';

      try {
        // Parse dates using user's timezone for correct natural language interpretation
        const parsedStartAt = parseDateTime(startAt, undefined, timezone);
        const parsedEndAt = parseDateTime(endAt, parsedStartAt, timezone);

        // Default end time to 1 hour after start if they're the same
        if (parsedEndAt.getTime() === parsedStartAt.getTime()) {
          parsedEndAt.setTime(parsedEndAt.getTime() + 60 * 60 * 1000);
        }

        if (parsedEndAt <= parsedStartAt) {
          return {
            success: false,
            error: 'End date must be after start date.',
          };
        }

        if (!driveId && (await missesPersonalEvents(ctx as ToolExecutionContext))) {
          return { success: false, error: 'This run does not work with personal events. Pass a driveId to create the event in a drive.' };
        }

        // Validate drive access if driveId is provided
        if (driveId) {
          if (!(await agentIsInDrive(ctx as ToolExecutionContext, driveId))) return { success: false, error: 'Drive not found.' };
          if (await driveDeniedByAppToken(ctx as ToolExecutionContext, driveId, 'edit')) {
            return { success: false, error: 'This token does not have access to this drive.' };
          }
          const canAccess = await isUserDriveMember(toolActor(ctx as ToolExecutionContext), driveId);
          if (!canAccess) {
            return {
              success: false,
              error: 'You do not have access to this drive.',
            };
          }
        }

        if (pageId && !(await agentMayLinkPage(ctx as ToolExecutionContext, pageId))) {
          return { success: false, error: 'Page not found.' };
        }

        // Validate agent trigger if provided
        let validatedAgent: { id: string; title: string } | null = null;
        if (agentTrigger) {
          if (!driveId) {
            return { success: false, error: 'Agent triggers require a drive event (driveId must be provided).' };
          }
          if (!agentTrigger.prompt && !agentTrigger.instructionPageId) {
            return { success: false, error: 'Agent trigger needs either a prompt or instructionPageId.' };
          }

          // Validate agent page
          const [agent] = await db
            .select({ id: pages.id, type: pages.type, title: pages.title, isTrashed: pages.isTrashed, driveId: pages.driveId })
            .from(pages)
            .where(eq(pages.id, agentTrigger.agentPageId));

          if (!agent || !(await canViewCalendarPage(ctx as ToolExecutionContext, agent.id))) return { success: false, error: 'Agent page not found. Use list_agents to find available agents.' };
          if (agent.type !== 'AI_CHAT') return { success: false, error: `Page "${agent.id}" is not an AI agent. Only AI_CHAT pages can be triggered.` };
          if (agent.isTrashed) return { success: false, error: `Agent "${agent.id}" is in trash.` };
          if (!agent.driveId) return { success: false, error: 'Cannot trigger a personal agent page. Use a drive-based agent.' };
          if (agent.driveId !== driveId) {
            if (await driveDeniedByAppToken(ctx as ToolExecutionContext, agent.driveId, 'view')) {
              return { success: false, error: 'This token does not have access to the drive containing this agent.' };
            }
            const canAccessAgentDrive = await isUserDriveMember(toolActor(ctx as ToolExecutionContext), agent.driveId);
            if (!canAccessAgentDrive) return { success: false, error: 'You do not have access to the drive containing this agent.' };
          }
          validatedAgent = { id: agent.id, title: agent.title };

          // Validate instruction page
          if (agentTrigger.instructionPageId) {
            const [instrPage] = await db
              .select({ id: pages.id, isTrashed: pages.isTrashed, driveId: pages.driveId })
              .from(pages)
              .where(eq(pages.id, agentTrigger.instructionPageId));
            if (!instrPage || !(await canViewCalendarPage(ctx as ToolExecutionContext, instrPage.id))) return { success: false, error: 'Instruction page not found.' };
            if (instrPage.isTrashed) return { success: false, error: 'Instruction page is in trash.' };
            if (!instrPage.driveId) return { success: false, error: 'Cannot use a personal page as instructions.' };
            if (instrPage.driveId !== driveId) {
              if (await driveDeniedByAppToken(ctx as ToolExecutionContext, instrPage.driveId, 'view')) {
                return { success: false, error: 'This token does not have access to the instruction page drive.' };
              }
              const canAccessInstrDrive = await isUserDriveMember(toolActor(ctx as ToolExecutionContext), instrPage.driveId);
              if (!canAccessInstrDrive) return { success: false, error: 'You do not have access to the instruction page drive.' };
            }
          }

          // Validate context pages
          const ctxIds = agentTrigger.contextPageIds ?? [];
          if (ctxIds.length > 0) {
            const ctxPages = await db
              .select({ id: pages.id, driveId: pages.driveId, isTrashed: pages.isTrashed })
              .from(pages)
              .where(inArray(pages.id, ctxIds));
            const viewable = await Promise.all(ctxPages.map(p => canViewCalendarPage(ctx as ToolExecutionContext, p.id)));
            const foundIds = new Set(ctxPages.filter((_, i) => viewable[i]).map(p => p.id));
            const missingIds = ctxIds.filter(id => !foundIds.has(id));
            if (missingIds.length > 0) return { success: false, error: `Context page(s) not found: ${missingIds.join(', ')}` };
            for (const cp of ctxPages) {
              if (cp.isTrashed) continue;
              if (!cp.driveId) return { success: false, error: `Context page ${cp.id} is a personal page and cannot be used.` };
              if (cp.driveId !== driveId) {
                return { success: false, error: `Context page ${cp.id} must be in the same drive as the event. Cross-drive context is not loaded at execution time.` };
              }
            }
          }
        }

        // Validate attendees constraints
        // Personal events (no driveId) cannot have any attendees
        if (attendeeIds && attendeeIds.length > 0 && !driveId) {
          return {
            success: false,
            error: 'Personal calendar events cannot have attendees. Use a drive event for collaboration.',
          };
        }

        const otherAttendees = (attendeeIds ?? []).filter((id) => id !== userId);
        if (otherAttendees.length > 0) {

          // PRIVATE events cannot have additional attendees
          if (visibility === 'PRIVATE') {
            return {
              success: false,
              error: 'Private events cannot have attendees other than the creator.',
            };
          }

          // For drive events, verify all proposed attendees are drive members.
          // New events have no shared drives yet; getDriveRecipientUserIds suffices.
          if (driveId) {
            const memberIds = await getDriveRecipientUserIds(driveId);
            const memberSet = new Set(memberIds);
            const nonMembers = otherAttendees.filter((id) => !memberSet.has(id));

            if (nonMembers.length > 0) {
              return {
                success: false,
                error: `All attendees must be members of the drive. ${nonMembers.length} user(s) are not members.`,
              };
            }
          }
        }

        // Event + attendees + (optional) agent trigger setup are written
        // atomically. Aligns with the REST POST path (apps/web/src/app/api/
        // calendar/events/route.ts): a failure during trigger creation must
        // roll back the event so we never leave an orphan event in the
        // calendar without its scheduled fire.
        const scheduledByAgentPageId = (ctx as ToolExecutionContext)?.chatSource?.agentPageId;

        const { event, triggerId: createdTriggerIdInTx } = await db.transaction(async (tx) => {
          const [createdEvent] = await tx
            .insert(calendarEvents)
            .values({
              driveId: driveId ?? null,
              createdById: userId,
              pageId: pageId ?? null,
              title,
              description: description ?? null,
              location: location ?? null,
              startAt: parsedStartAt,
              endAt: parsedEndAt,
              allDay,
              timezone,
              recurrenceRule: recurrence ?? null,
              visibility,
              color,
              updatedAt: new Date(),
            })
            .returning();

          await tx.insert(eventAttendees).values({
            eventId: createdEvent.id,
            userId: userId,
            status: 'ACCEPTED',
            isOrganizer: true,
            respondedAt: new Date(),
          });

          if (otherAttendees.length > 0) {
            await tx.insert(eventAttendees).values(
              otherAttendees.map((attendeeId) => ({
                eventId: createdEvent.id,
                userId: attendeeId,
                status: 'PENDING' as const,
                isOrganizer: false,
              }))
            );
          }

          let createdTriggerIdLocal: string | null = null;
          if (agentTrigger && driveId && validatedAgent) {
            const { triggerId: newTriggerId } = await upsertCalendarTriggerWorkflowInTx(tx, {
              driveId,
              scheduledById: userId,
              calendarEventId: createdEvent.id,
              triggerAt: parsedStartAt,
              timezone,
              agentTrigger: {
                agentPageId: agentTrigger.agentPageId,
                prompt: agentTrigger.prompt,
                instructionPageId: agentTrigger.instructionPageId ?? null,
                contextPageIds: agentTrigger.contextPageIds ?? [],
              },
              recurrenceRule: recurrence ?? null,
              recurrenceExceptions: [],
            });

            await tx
              .update(calendarEvents)
              .set({
                metadata: {
                  isTrigger: true,
                  triggerType: 'agent_execution',
                  triggerId: newTriggerId,
                  scheduledByAgentPageId,
                } satisfies CalendarTriggerMetadata,
              })
              .where(eq(calendarEvents.id, createdEvent.id));

            createdTriggerIdLocal = newTriggerId;
          }

          return { event: createdEvent, triggerId: createdTriggerIdLocal };
        });

        const triggerId: string | null = createdTriggerIdInTx;

        // Broadcast event creation (best-effort)
        try {
          await broadcastCalendarEvent({
            eventId: event.id,
            driveId: driveId ?? null,
            operation: 'created',
            userId,
            attendeeIds: [userId, ...otherAttendees],
          });
        } catch (broadcastErr) {
          calendarWriteLogger.error('Failed to broadcast event creation', broadcastErr instanceof Error ? broadcastErr : undefined, {
            eventId: maskIdentifier(event.id),
          });
        }

        calendarWriteLogger.info('Calendar event created via AI tool', {
          eventId: maskIdentifier(event.id),
          userId: maskIdentifier(userId),
          driveId: driveId ? maskIdentifier(driveId) : null,
          attendeeCount: otherAttendees.length + 1,
          hasAgentTrigger: !!agentTrigger,
        });

        return {
          success: true,
          data: {
            id: event.id,
            title: event.title,
            startAt: event.startAt.toISOString(),
            endAt: event.endAt.toISOString(),
            allDay: event.allDay,
            timezone: event.timezone,
            location: event.location,
            description: event.description,
            recurrenceRule: event.recurrenceRule,
            color: event.color,
            driveId: event.driveId,
            visibility: event.visibility,
            attendeesInvited: otherAttendees.length,
            ...(triggerId && { triggerId }),
          },
          summary: `Created "${title}" for ${formatDateInTimezone(parsedStartAt, timezone)}${otherAttendees.length > 0 ? ` with ${otherAttendees.length} attendee${otherAttendees.length === 1 ? '' : 's'}` : ''}${validatedAgent ? ` — agent "${validatedAgent.title}" will execute at that time` : ''}`,
          stats: {
            eventCount: 1,
            attendeesInvited: otherAttendees.length,
          },
          nextSteps: [
            'Use list_calendar_events to see upcoming meetings',
            'Use invite_calendar_attendees to add more participants',
            'Use update_calendar_event to modify event details',
            ...(triggerId ? ['Use delete_calendar_event to cancel the scheduled agent work'] : []),
          ],
        };
      } catch (error) {
        calendarWriteLogger.error('Failed to create calendar event', error instanceof Error ? error : undefined, {
          userId: maskIdentifier(userId),
          title,
        });
        throw new Error(
          `Failed to create calendar event: ${errorLogFields(error).error}`
        );
      }
    },
  }),

  /**
   * Update an existing calendar event
   */
  update_calendar_event: tool({
    description:
      'Update an existing calendar event. Only the event creator can update events. Supports partial updates - only specify the fields you want to change. To add or change an agent trigger on an existing event, prefer set_calendar_trigger instead.',
    inputSchema: z.object({
      eventId: z.string().describe('The unique ID of the event to update'),
      title: z.string().min(1).max(500).optional().describe('New event title'),
      startAt: z
        .string()
        .optional()
        .describe('New start date/time (ISO 8601 or natural language)'),
      endAt: z.string().optional().describe('New end date/time (ISO 8601 or natural language)'),
      description: z.string().max(10000).nullable().optional().describe('New event description'),
      location: z.string().max(1000).nullable().optional().describe('New event location'),
      allDay: z.boolean().optional().describe('Whether this is an all-day event'),
      timezone: z.string().optional().describe('New timezone'),
      recurrence: recurrenceRuleSchema.describe('New recurrence rule'),
      visibility: z
        .enum(['DRIVE', 'ATTENDEES_ONLY', 'PRIVATE'])
        .optional()
        .describe('New visibility setting'),
      color: z.string().optional().describe('New color category'),
      pageId: z.string().nullable().optional().describe('Page ID to link to'),
      agentTrigger: z.union([
        agentTriggerBaseSchema,
        z.null().describe('Pass null to remove an existing agent trigger.'),
      ]).optional().describe('Upsert (object) or remove (null) the event\'s agent trigger. Requires the event to live in a drive.'),
    }),
    execute: async (
      { eventId, title, startAt, endAt, description, location, allDay, timezone, recurrence, visibility, color, pageId, agentTrigger },
      { experimental_context: ctx }
    ) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      try {
        // Get existing event
        const event = await db.query.calendarEvents.findFirst({
          where: and(eq(calendarEvents.id, eventId), eq(calendarEvents.isTrashed, false)),
        });

        const mayChange = !!event && (await agentMayChangeEvent(ctx as ToolExecutionContext, event));
        if (!event || !(mayChange || isOwnRunEvent(ctx as ToolExecutionContext, event))) {
          return {
            success: false,
            error: 'Event not found.',
          };
        }

        // A scoped MCP token may only touch events whose drive is in scope,
        // even for events it created in another drive (no-op for unscoped callers).
        if (event.driveId && await driveDeniedByAppToken(ctx as ToolExecutionContext, event.driveId, 'edit')) {
          return { success: false, error: 'This token does not have access to this event’s drive.' };
        }
        // A drive-limited key has no identity power over the owner's PERSONAL
        // (drive-less) events — it belongs to a workspace, not to all of you.
        if (isClosedToKey(ctx as ToolExecutionContext, event)) {
          return { success: false, error: 'This access is limited to drives and cannot modify personal events.' };
        }

        // Check edit permission
        const editCheck = await canEditEvent(userId, event);
        if (!editCheck.canEdit) {
          return {
            success: false,
            error: editCheck.reason || 'You cannot edit this event.',
          };
        }

        // Reached only as the event that started the run: its details, not who sees it or what it starts.
        if (!mayChange && (agentTrigger !== undefined || (visibility !== undefined && visibility !== event.visibility))) {
          return { success: false, error: 'This run cannot change the visibility or the agent trigger of this event.' };
        }

        if (pageId && !(await agentMayLinkPage(ctx as ToolExecutionContext, pageId))) {
          return { success: false, error: 'Page not found.' };
        }

        // Parse dates if provided, using user timezone for correct interpretation
        const updateTimezone = timezone ?? event.timezone ?? (ctx as ToolExecutionContext)?.timezone;
        const parsedStartAt = startAt ? parseDateTime(startAt, undefined, updateTimezone) : undefined;
        const parsedEndAt = endAt ? parseDateTime(endAt, parsedStartAt ?? event.startAt, updateTimezone) : undefined;

        // Validate dates
        const newStartAt = parsedStartAt ?? event.startAt;
        const newEndAt = parsedEndAt ?? event.endAt;
        if (newEndAt <= newStartAt) {
          return {
            success: false,
            error: 'End date must be after start date.',
          };
        }

        // Build update object with only provided fields
        const updates: Partial<typeof calendarEvents.$inferInsert> = {
          updatedAt: new Date(),
        };

        if (title !== undefined) updates.title = title;
        if (parsedStartAt !== undefined) updates.startAt = parsedStartAt;
        if (parsedEndAt !== undefined) updates.endAt = parsedEndAt;
        if (description !== undefined) updates.description = description;
        if (location !== undefined) updates.location = location;
        if (allDay !== undefined) updates.allDay = allDay;
        if (timezone !== undefined) updates.timezone = timezone;
        if (recurrence !== undefined) updates.recurrenceRule = recurrence;
        if (visibility !== undefined) updates.visibility = visibility;
        if (color !== undefined) updates.color = color;
        if (pageId !== undefined) updates.pageId = pageId;

        // Reject agentTrigger upserts on personal events; trigger executor
        // needs a drive context to resolve agent / instruction / context pages.
        if (agentTrigger && !event.driveId) {
          return {
            success: false,
            error: 'Agent triggers require a drive event. This event has no drive.',
          };
        }

        // Pre-validate agentTrigger BEFORE opening the tx so a bad payload
        // (off-drive agent / context page, missing prompt-or-instruction)
        // doesn't briefly hold row locks during the event update.
        if (agentTrigger && event.driveId) {
          try {
            await validateCalendarAgentTrigger(db, {
              driveId: event.driveId,
              agentTrigger,
              canViewPage: (id) => canViewCalendarPage(ctx as ToolExecutionContext, id),
              isAgentClosed: (id) => isChatPageClosed(ctx as ToolExecutionContext, id),
              calendarEventId: eventId,
            });
          } catch (err) {
            if (!(err instanceof AgentTriggerInputError)) throw err;
            return { success: false, error: err.message };
          }
        }

        // Single transaction wraps: PRIVATE-visibility attendee cleanup,
        // event update, trigger time re-aim, and agentTrigger upsert/remove.
        // All-or-nothing so a partial failure (e.g. trigger upsert hits a FK
        // surprise) rolls the event update back too.
        let removedAttendeesCount = 0;
        let nowRunsAsSaver = false;
        const updatedEvent = await db.transaction(async (tx) => {
          // [D-OW-33] ruling: an org-drive event made more visible is refused while the drive's org is lapsed, judged
          // on the event row locked in this transaction (the same guard as PATCH /api/calendar/events/[eventId]).
          if (visibility !== undefined && (await checkCalendarVisibilityMayLoosen(tx, eventId, visibility))) {
            throw new OrgLapsedError();
          }
          if (visibility === 'PRIVATE' && event.visibility !== 'PRIVATE') {
            const deletedAttendees = await tx
              .delete(eventAttendees)
              .where(
                and(
                  eq(eventAttendees.eventId, eventId),
                  ne(eventAttendees.userId, event.createdById)
                )
              )
              .returning({ userId: eventAttendees.userId });
            removedAttendeesCount = deletedAttendees.length;
          }

          const [updated] = await tx
            .update(calendarEvents)
            .set(updates)
            .where(eq(calendarEvents.id, eventId))
            .returning();

          const effectiveRecurrenceRule = recurrence !== undefined ? recurrence : event.recurrenceRule;
          if (agentTrigger === null) {
            await removeCalendarTrigger(tx, eventId);
          } else if (agentTrigger && event.driveId) {
            ({ nowRunsAsSaver } = await upsertCalendarTriggerWorkflowInTx(tx, {
              driveId: event.driveId,
              scheduledById: userId,
              calendarEventId: eventId,
              triggerAt: updated.startAt,
              timezone: updated.timezone ?? 'UTC',
              agentTrigger,
              recurrenceRule: effectiveRecurrenceRule,
              recurrenceExceptions: event.recurrenceExceptions ?? [],
            }));
          } else if (agentTrigger === undefined && (parsedStartAt || recurrence !== undefined)) {
            // The times moved but the trigger wasn't sent: its waiting runs follow the event,
            // as they do in PATCH /api/calendar/events/[eventId].
            await resyncCalendarTriggerTimings(
              tx,
              eventId,
              updated.startAt,
              effectiveRecurrenceRule,
              event.recurrenceExceptions ?? [],
            );
          }

          return updated;
        });

        if (removedAttendeesCount > 0) {
          calendarWriteLogger.info('Removed attendees due to PRIVATE visibility change', {
            eventId: maskIdentifier(eventId),
            removedCount: removedAttendeesCount,
          });
        }

        // Get all attendee IDs for broadcasting
        const attendeeIds = await getEventAttendeeIds(eventId);

        // Broadcast event update
        await broadcastCalendarEvent({
          eventId,
          driveId: updatedEvent.driveId,
          operation: 'updated',
          userId,
          attendeeIds,
        });

        calendarWriteLogger.info('Calendar event updated via AI tool', {
          eventId: maskIdentifier(eventId),
          userId: maskIdentifier(userId),
          updatedFields: Object.keys(updates).filter((k) => k !== 'updatedAt'),
        });

        const summaryParts = [`Updated "${updatedEvent.title}"`];
        if (removedAttendeesCount > 0) {
          summaryParts.push(`removed ${removedAttendeesCount} attendee${removedAttendeesCount > 1 ? 's' : ''} due to PRIVATE visibility`);
        }

        return {
          success: true,
          data: {
            id: updatedEvent.id,
            title: updatedEvent.title,
            startAt: updatedEvent.startAt.toISOString(),
            endAt: updatedEvent.endAt.toISOString(),
            allDay: updatedEvent.allDay,
            timezone: updatedEvent.timezone,
            location: updatedEvent.location,
            description: updatedEvent.description,
            recurrenceRule: updatedEvent.recurrenceRule,
            color: updatedEvent.color,
            visibility: updatedEvent.visibility,
          },
          summary: `${summaryParts.join(', ')}${nowRunsAsSaver ? `. Its agent trigger was changed. ${RUNS_AS_SAVER_NOTE}` : ''}`,
          stats: {
            fieldsUpdated: Object.keys(updates).filter((k) => k !== 'updatedAt').length,
            ...(removedAttendeesCount > 0 && { attendeesRemoved: removedAttendeesCount }),
          },
          nextSteps: [
            'Use get_calendar_event to see the updated event details',
            'Use list_calendar_events to see all upcoming events',
          ],
        };
      } catch (error) {
        calendarWriteLogger.error('Failed to update calendar event', error instanceof Error ? error : undefined, {
          userId: maskIdentifier(userId),
          eventId: maskIdentifier(eventId),
        });
        throw new Error(
          `Failed to update calendar event: ${errorLogFields(error).error}`
        );
      }
    },
  }),

  /**
   * Delete (soft) a calendar event
   */
  delete_calendar_event: tool({
    description: 'Delete a calendar event (moves to trash). Only the event creator can delete events.',
    inputSchema: z.object({
      eventId: z.string().describe('The unique ID of the event to delete'),
    }),
    execute: async ({ eventId }, { experimental_context: ctx }) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      try {
        // Get existing event
        const event = await db.query.calendarEvents.findFirst({
          where: and(eq(calendarEvents.id, eventId), eq(calendarEvents.isTrashed, false)),
        });

        if (!event || !(await agentMayChangeEvent(ctx as ToolExecutionContext, event))) {
          return {
            success: false,
            error: 'Event not found.',
          };
        }

        // A scoped MCP token may only touch events whose drive is in scope,
        // even for events it created in another drive (no-op for unscoped callers).
        if (event.driveId && await driveDeniedByAppToken(ctx as ToolExecutionContext, event.driveId, 'edit')) {
          return { success: false, error: 'This token does not have access to this event’s drive.' };
        }
        // A drive-limited key has no identity power over the owner's PERSONAL
        // (drive-less) events — it belongs to a workspace, not to all of you.
        if (isClosedToKey(ctx as ToolExecutionContext, event)) {
          return { success: false, error: 'This access is limited to drives and cannot modify personal events.' };
        }

        // Check edit permission
        const editCheck = await canEditEvent(userId, event);
        if (!editCheck.canEdit) {
          return {
            success: false,
            error: editCheck.reason || 'You cannot delete this event.',
          };
        }

        // Get all attendee IDs before deletion for broadcasting
        const attendeeIds = await getEventAttendeeIds(eventId);

        // Write a cancelled audit row for each trigger that has not yet been
        // processed. Skip triggers that already have any workflow_runs row —
        // appending 'cancelled' alongside an existing success/error/running
        // row would pollute history and contradict the recorded outcome.
        // The NOT EXISTS subquery uses workflow_runs_source_lookup_idx for
        // an index-only check.
        const eventMeta = event.metadata as CalendarTriggerMetadata | null;
        if (eventMeta?.isTrigger) {
          const unfiredTriggers = await db
            .select({ id: calendarTriggers.id, workflowId: calendarTriggers.workflowId, triggerAt: calendarTriggers.triggerAt })
            .from(calendarTriggers)
            .where(and(
              eq(calendarTriggers.calendarEventId, eventId),
              sql`NOT EXISTS (
                SELECT 1 FROM ${workflowRuns}
                WHERE ${workflowRuns.sourceTable} = 'calendarTriggers'
                  AND ${workflowRuns.sourceId} = ${calendarTriggers.id}
              )`,
            ));

          if (unfiredTriggers.length > 0) {
            await db.insert(workflowRuns).values(
              unfiredTriggers.map(t => ({
                workflowId: t.workflowId,
                sourceTable: 'calendarTriggers' as const,
                sourceId: t.id,
                triggerAt: t.triggerAt,
                status: 'cancelled' as const,
                endedAt: new Date(),
                error: 'Calendar event deleted',
              }))
            );
          }
        }

        // Soft delete the event
        await db
          .update(calendarEvents)
          .set({
            isTrashed: true,
            trashedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(calendarEvents.id, eventId));

        // Broadcast event deletion
        await broadcastCalendarEvent({
          eventId,
          driveId: event.driveId,
          operation: 'deleted',
          userId,
          attendeeIds,
        });

        calendarWriteLogger.info('Calendar event deleted via AI tool', {
          eventId: maskIdentifier(eventId),
          userId: maskIdentifier(userId),
        });

        return {
          success: true,
          data: {
            id: event.id,
            title: event.title,
          },
          summary: `Deleted "${event.title}"`,
          stats: {
            deletedCount: 1,
            attendeesNotified: attendeeIds.length,
          },
          nextSteps: ['Use list_calendar_events to see remaining events', 'Use create_calendar_event to schedule a new event'],
        };
      } catch (error) {
        calendarWriteLogger.error('Failed to delete calendar event', error instanceof Error ? error : undefined, {
          userId: maskIdentifier(userId),
          eventId: maskIdentifier(eventId),
        });
        throw new Error(
          `Failed to delete calendar event: ${errorLogFields(error).error}`
        );
      }
    },
  }),

  /**
   * Update RSVP status for the current user
   */
  rsvp_calendar_event: tool({
    description:
      'Update your RSVP status for a calendar event. You must be an attendee of the event to RSVP.',
    inputSchema: z.object({
      eventId: z.string().describe('The unique ID of the event'),
      status: z
        .enum(['ACCEPTED', 'DECLINED', 'TENTATIVE'])
        .describe('Your RSVP response: ACCEPTED (attending), DECLINED (not attending), TENTATIVE (might attend)'),
      responseNote: z
        .string()
        .max(500)
        .nullable()
        .optional()
        .describe('Optional note with your response'),
    }),
    execute: async ({ eventId, status, responseNote }, { experimental_context: ctx }) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      try {
        // Verify event exists
        const event = await db.query.calendarEvents.findFirst({
          where: and(eq(calendarEvents.id, eventId), eq(calendarEvents.isTrashed, false)),
        });

        if (!event || !(await agentMayChangeEvent(ctx as ToolExecutionContext, event))) {
          return {
            success: false,
            error: 'Event not found.',
          };
        }

        // An answer is the person's own: whoever may read the event may give it, through a drive it is shared into too.
        if (!(await eventDrivesAdmit(ctx as ToolExecutionContext, event))) {
          return { success: false, error: 'This token does not have access to this event’s drive.' };
        }

        // Verify user is an attendee
        const attendee = await db.query.eventAttendees.findFirst({
          where: and(eq(eventAttendees.eventId, eventId), eq(eventAttendees.userId, userId)),
        });

        if (!attendee) {
          return {
            success: false,
            error: 'You are not an attendee of this event.',
          };
        }

        // Update RSVP
        const [updatedAttendee] = await db
          .update(eventAttendees)
          .set({
            status,
            responseNote: responseNote ?? null,
            respondedAt: new Date(),
          })
          .where(and(eq(eventAttendees.eventId, eventId), eq(eventAttendees.userId, userId)))
          .returning();

        // Broadcast RSVP update
        const allAttendeeIds = await getEventAttendeeIds(eventId);

        await broadcastCalendarEvent({
          eventId,
          driveId: event.driveId,
          operation: 'rsvp_updated',
          userId,
          attendeeIds: allAttendeeIds,
        });

        calendarWriteLogger.info('Calendar RSVP updated via AI tool', {
          eventId: maskIdentifier(eventId),
          userId: maskIdentifier(userId),
          status,
        });

        return {
          success: true,
          data: {
            eventId,
            eventTitle: event.title,
            status: updatedAttendee.status,
            responseNote: updatedAttendee.responseNote,
          },
          summary: `RSVP updated to ${status} for "${event.title}"`,
          stats: {
            rsvpStatus: status,
          },
          nextSteps: [
            'Use list_calendar_events to see your upcoming events',
            'Use get_calendar_event to see who else is attending',
          ],
        };
      } catch (error) {
        calendarWriteLogger.error('Failed to update RSVP', error instanceof Error ? error : undefined, {
          userId: maskIdentifier(userId),
          eventId: maskIdentifier(eventId),
        });
        throw new Error(`Failed to update RSVP: ${errorLogFields(error).error}`);
      }
    },
  }),

  /**
   * Invite attendees to an event
   */
  invite_calendar_attendees: tool({
    description:
      'Add attendees to a calendar event. Only the event creator can invite attendees. For drive events, attendees must be drive members.',
    inputSchema: z.object({
      eventId: z.string().describe('The unique ID of the event'),
      userIds: z.array(z.string()).min(1).describe('User IDs to invite'),
      isOptional: z.boolean().optional().describe('Whether these attendees are optional (default: false)'),
    }),
    execute: async ({ eventId, userIds, isOptional: isOptionalInput }, { experimental_context: ctx }) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      // Apply defaults
      const isOptional = isOptionalInput ?? false;
      const context = ctx as ToolExecutionContext | undefined;

      try {
        // Verify event exists
        const event = await db.query.calendarEvents.findFirst({
          where: and(eq(calendarEvents.id, eventId), eq(calendarEvents.isTrashed, false)),
        });

        if (!event || !(await agentMayChangeEvent(ctx as ToolExecutionContext, event))) {
          return {
            success: false,
            error: 'Event not found.',
          };
        }

        // MCP scope ceiling: write operations are gated on the home drive
        if (context && event.driveId && await driveDeniedByAppToken(context, event.driveId, 'edit')) {
          return { success: false, error: 'Event is outside the scope of your access token.' };
        }
        if (context && isClosedToKey(context, event)) {
          return { success: false, error: 'This access is limited to drives and cannot reach personal events.' };
        }

        // Only creator can add attendees
        if (event.createdById !== userId) {
          return {
            success: false,
            error: 'Only the event creator can add attendees.',
          };
        }

        // PRIVATE events cannot have additional attendees
        if (event.visibility === 'PRIVATE') {
          return {
            success: false,
            error: 'Private events cannot have attendees other than the creator.',
          };
        }

        // Deduplicate userIds
        const uniqueUserIds = [...new Set(userIds)];

        // For drive events, verify all proposed attendees are members of the
        // home drive OR any drive the event is shared with.
        if (event.driveId) {
          const memberIds = await getAllMemberUserIdsForEvent(eventId, event.driveId);
          const nonMembers = uniqueUserIds.filter((id) => !memberIds.has(id));

          if (nonMembers.length > 0) {
            return {
              success: false,
              error: `All attendees must be members of the drive. ${nonMembers.length} user(s) are not members.`,
            };
          }
        }

        // Get existing attendees to avoid duplicates
        const existingAttendees = await db
          .select({ userId: eventAttendees.userId })
          .from(eventAttendees)
          .where(eq(eventAttendees.eventId, eventId));

        const existingUserIds = new Set(existingAttendees.map((a) => a.userId));
        const newUserIds = uniqueUserIds.filter((id) => !existingUserIds.has(id));

        if (newUserIds.length === 0) {
          return {
            success: true,
            data: { newlyInvited: 0 },
            summary: 'All specified users are already attendees of this event.',
            stats: { alreadyAttendees: uniqueUserIds.length },
            nextSteps: ['Use get_calendar_event to see the attendee list'],
          };
        }

        // Add new attendees. [D-OW-33] ruling: adding attendees to an org-drive event widens who reads org content,
        // refused while the drive's org is lapsed (read in the insert's transaction). Removing attendees still works.
        const lapsed = await db.transaction(async (tx) => {
          if (event.driveId && (await checkDriveMayLoosen(tx, event.driveId, true))) return true;
          await tx.insert(eventAttendees).values(
            newUserIds.map((attendeeId) => ({
              eventId,
              userId: attendeeId,
              status: 'PENDING' as const,
              isOrganizer: false,
              isOptional,
            }))
          );
          return false;
        });
        if (lapsed) return { success: false, error: new OrgLapsedError().message };

        // Broadcast to new attendees
        await broadcastCalendarEvent({
          eventId,
          driveId: event.driveId,
          operation: 'updated',
          userId,
          attendeeIds: newUserIds,
        });

        calendarWriteLogger.info('Calendar attendees invited via AI tool', {
          eventId: maskIdentifier(eventId),
          userId: maskIdentifier(userId),
          invitedCount: newUserIds.length,
        });

        return {
          success: true,
          data: {
            eventId,
            eventTitle: event.title,
            newlyInvited: newUserIds.length,
            skippedExisting: uniqueUserIds.length - newUserIds.length,
          },
          summary: `Invited ${newUserIds.length} attendee${newUserIds.length === 1 ? '' : 's'} to "${event.title}"`,
          stats: {
            newlyInvited: newUserIds.length,
            skippedExisting: uniqueUserIds.length - newUserIds.length,
          },
          nextSteps: [
            'Use get_calendar_event to see all attendees and their RSVP status',
            'Attendees will receive invitations and can RSVP',
          ],
        };
      } catch (error) {
        calendarWriteLogger.error('Failed to invite calendar attendees', error instanceof Error ? error : undefined, {
          userId: maskIdentifier(userId),
          eventId: maskIdentifier(eventId),
        });
        throw new Error(
          `Failed to invite attendees: ${errorLogFields(error).error}`
        );
      }
    },
  }),

  /**
   * Remove an attendee from an event
   */
  remove_calendar_attendee: tool({
    description:
      'Remove an attendee from a calendar event. Event creator can remove any attendee. Attendees can remove themselves.',
    inputSchema: z.object({
      eventId: z.string().describe('The unique ID of the event'),
      targetUserId: z
        .string()
        .optional()
        .describe('User ID to remove. If not specified, removes the current user.'),
    }),
    execute: async ({ eventId, targetUserId }, { experimental_context: ctx }) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      const removeUserId = targetUserId ?? userId;

      try {
        // Verify event exists
        const event = await db.query.calendarEvents.findFirst({
          where: and(eq(calendarEvents.id, eventId), eq(calendarEvents.isTrashed, false)),
        });

        if (!event || !(await agentMayChangeEvent(ctx as ToolExecutionContext, event))) {
          return {
            success: false,
            error: 'Event not found.',
          };
        }

        // Leaving is the person's own, like an RSVP. Removing somebody else is a change to the event: its home drive's.
        const admitted = removeUserId === userId
          ? await eventDrivesAdmit(ctx as ToolExecutionContext, event)
          : event.driveId === null || !(await driveDeniedByAppToken(ctx as ToolExecutionContext, event.driveId, 'edit'));
        if (!admitted) {
          return { success: false, error: 'This token does not have access to this event’s drive.' };
        }

        // Check permissions
        // Users can remove themselves, only creator can remove others
        if (removeUserId !== userId && event.createdById !== userId) {
          return {
            success: false,
            error: 'Only the event creator can remove other attendees.',
          };
        }

        // Cannot remove the organizer/creator
        const targetAttendee = await db.query.eventAttendees.findFirst({
          where: and(eq(eventAttendees.eventId, eventId), eq(eventAttendees.userId, removeUserId)),
        });

        if (!targetAttendee) {
          return {
            success: false,
            error: 'User is not an attendee of this event.',
          };
        }

        if (targetAttendee.isOrganizer) {
          return {
            success: false,
            error: 'Cannot remove the event organizer.',
          };
        }

        // Remove attendee
        await db
          .delete(eventAttendees)
          .where(and(eq(eventAttendees.eventId, eventId), eq(eventAttendees.userId, removeUserId)));

        // Broadcast removal
        await broadcastCalendarEvent({
          eventId,
          driveId: event.driveId,
          operation: 'updated',
          userId,
          attendeeIds: [removeUserId],
        });

        calendarWriteLogger.info('Calendar attendee removed via AI tool', {
          eventId: maskIdentifier(eventId),
          userId: maskIdentifier(userId),
          removedUserId: maskIdentifier(removeUserId),
        });

        return {
          success: true,
          data: {
            eventId,
            eventTitle: event.title,
            removedUserId: removeUserId,
          },
          summary:
            removeUserId === userId
              ? `You have been removed from "${event.title}"`
              : `Removed attendee from "${event.title}"`,
          stats: {
            removedCount: 1,
          },
          nextSteps: [
            'Use get_calendar_event to see the updated attendee list',
            'Use invite_calendar_attendees to add new participants',
          ],
        };
      } catch (error) {
        calendarWriteLogger.error('Failed to remove calendar attendee', error instanceof Error ? error : undefined, {
          userId: maskIdentifier(userId),
          eventId: maskIdentifier(eventId),
          targetUserId: maskIdentifier(removeUserId),
        });
        throw new Error(
          `Failed to remove attendee: ${errorLogFields(error).error}`
        );
      }
    },
  }),

  share_event_with_drive: tool({
    description:
      'Share a calendar event with an additional drive so members of that drive can see it. ' +
      'No duplicate event is created — the original event appears in both drives. ' +
      'Triggers remain tied to the home drive and are not affected by sharing.',
    inputSchema: z.object({
      eventId: z.string().describe('The ID of the calendar event to share'),
      driveId: z.string().describe('The ID of the drive to share the event into'),
    }),
    execute: async ({ eventId, driveId }, { experimental_context: ctx }) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) throw new Error('Authentication required');

      const context = ctx as ToolExecutionContext | undefined;

      // Load event for scope ceiling on the home drive
      const event = await db.query.calendarEvents.findFirst({
        where: and(eq(calendarEvents.id, eventId), eq(calendarEvents.isTrashed, false)),
        columns: { id: true, driveId: true },
      });
      if (!event || !(await agentMayChangeEvent(ctx as ToolExecutionContext, event))) return { success: false, error: 'Event not found.' };
      if (!(await agentIsInDrive(ctx as ToolExecutionContext, driveId))) return { success: false, error: 'Drive not found.' };

      if (context && event.driveId && await driveDeniedByAppToken(context, event.driveId, 'edit')) {
        return { success: false, error: 'Event is outside the scope of your access token.' };
      }
      if (context && isClosedToKey(context, event)) {
        return { success: false, error: 'This access is limited to drives and cannot reach personal events.' };
      }
      if (context && await driveDeniedByAppToken(context, driveId, 'edit')) {
        return { success: false, error: 'Target drive is outside the scope of your access token.' };
      }

      const result = await shareEventWithDrive({ actor: toolActor(ctx as ToolExecutionContext), eventId, driveId });
      if (!result.ok) {
        return { success: false, error: result.error };
      }

      calendarWriteLogger.info('Event shared with drive via AI tool', {
        eventId: maskIdentifier(eventId),
        driveId: maskIdentifier(driveId),
        userId: maskIdentifier(userId),
      });

      return {
        success: true,
        data: { eventId, driveId },
        summary: `Event has been shared with the drive. Members of that drive can now see it.`,
        nextSteps: [
          'Use list_event_drives to see all drives the event is shared with',
          'Use unshare_event_from_drive to remove the event from a drive',
        ],
      };
    },
  }),

  unshare_event_from_drive: tool({
    description:
      'Remove a calendar event from a shared drive. The event itself is not deleted — ' +
      'it continues to exist in its home drive. Cannot remove from the home drive.',
    inputSchema: z.object({
      eventId: z.string().describe('The ID of the calendar event to unshare'),
      driveId: z.string().describe('The ID of the drive to remove the event from'),
    }),
    execute: async ({ eventId, driveId }, { experimental_context: ctx }) => {
      const userId = (ctx as ToolExecutionContext)?.userId;
      if (!userId) throw new Error('Authentication required');

      const context = ctx as ToolExecutionContext | undefined;

      // Load event for scope ceiling on the home drive
      const event = await db.query.calendarEvents.findFirst({
        where: and(eq(calendarEvents.id, eventId), eq(calendarEvents.isTrashed, false)),
        columns: { id: true, driveId: true },
      });
      if (!event || !(await agentMayChangeEvent(ctx as ToolExecutionContext, event))) return { success: false, error: 'Event not found.' };
      if (!(await agentIsInDrive(ctx as ToolExecutionContext, driveId))) return { success: false, error: 'Drive not found.' };

      if (context && event.driveId && await driveDeniedByAppToken(context, event.driveId, 'edit')) {
        return { success: false, error: 'Event is outside the scope of your access token.' };
      }
      if (context && isClosedToKey(context, event)) {
        return { success: false, error: 'This access is limited to drives and cannot reach personal events.' };
      }

      const result = await unshareEventFromDrive({ actor: toolActor(ctx as ToolExecutionContext), eventId, driveId });
      if (!result.ok) {
        return { success: false, error: result.error };
      }

      calendarWriteLogger.info('Event unshared from drive via AI tool', {
        eventId: maskIdentifier(eventId),
        driveId: maskIdentifier(driveId),
        userId: maskIdentifier(userId),
      });

      return {
        success: true,
        data: { eventId, driveId },
        summary: `Event has been removed from the drive. It still exists in its home drive.`,
        nextSteps: [
          'Use list_event_drives to see the remaining drives the event is shared with',
          'Use share_event_with_drive to share it again',
        ],
      };
    },
  }),
};
