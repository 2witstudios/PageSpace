import { NextResponse, after } from 'next/server';
import { z } from 'zod';
import { db } from '@pagespace/db/db'
import { eq, and } from '@pagespace/db/operators'
import { calendarEvents, eventAttendees } from '@pagespace/db/schema/calendar';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { authenticateRequestWithOptions, isAuthError, checkMCPDriveScope, canPrincipalViewPage, isPrincipalDriveOwnerOrAdmin, getPrincipalDriveIds, isScopedMCPAuth, type AuthResult } from '@/lib/auth';
import { isChatPageClosedTo } from '@/lib/auth/chat-page-scope';
import { isUserMemberOfAnyEventDrive, getAllDriveIdsForEvent } from '@pagespace/lib/services/calendar-event-drive-service';
import { viewableByPrincipal } from '@/lib/auth/viewable-pages';
import { hideEventLinks } from '@/lib/calendar/hide-event-links';
import { broadcastCalendarEvent } from '@/lib/websocket/calendar-events';
import { pushEventUpdateToGoogle, pushEventDeleteToGoogle } from '@/lib/integrations/google-calendar/push-service';
import { parseDatetimeInTimezone } from '@/lib/ai/core/timestamp-utils';
import { resolveTimezone } from '@/lib/ai/core/personalization-utils';
import {
  removeCalendarTrigger,
  resyncCalendarTriggerTimings,
  upsertCalendarTriggerWorkflowInTx,
  validateCalendarAgentTrigger,
} from '@/lib/workflows/calendar-trigger-helpers';
import { AgentTriggerInputError } from '@/lib/workflows/agent-trigger-shared';
import { OrgLapsedError, checkCalendarVisibilityMayLoosen, isOrgLapsedError } from '@pagespace/lib/permissions/org-lapse-guard';
import { orgLapsedResponse } from '@/lib/orgs/org-lapsed-response';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { checkActorDriveAuthentication } from '@pagespace/lib/permissions/actor-authentication';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

// Schema for updating an event
const updateEventSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(10000).nullable().optional(),
  location: z.string().max(1000).nullable().optional(),
  startAt: z.coerce.date().optional(),
  endAt: z.coerce.date().optional(),
  allDay: z.boolean().optional(),
  timezone: z.string().optional(),
  recurrenceRule: z.object({
    frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']),
    interval: z.number().int().min(1).default(1),
    byDay: z.array(z.enum(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])).optional(),
    byMonthDay: z.array(z.number().int().min(1).max(31)).optional(),
    byMonth: z.array(z.number().int().min(1).max(12)).optional(),
    count: z.number().int().min(1).optional(),
    until: z.string().optional(),
  }).nullable().optional(),
  visibility: z.enum(['DRIVE', 'ATTENDEES_ONLY', 'PRIVATE']).optional(),
  color: z.string().optional(),
  pageId: z.string().nullable().optional(),
  // agentTrigger has three states:
  //   undefined → leave any existing trigger alone
  //   null      → remove the trigger
  //   object    → upsert with these fields
  agentTrigger: z.object({
    agentPageId: z.string(),
    prompt: z.string().trim().max(10000).optional(),
    instructionPageId: z.string().nullable().optional(),
    contextPageIds: z.array(z.string()).max(10).optional(),
  }).refine(
    (d) => Boolean(d.prompt) || Boolean(d.instructionPageId),
    { message: 'agentTrigger needs either a prompt or an instructionPageId' },
  ).nullable().optional(),
});

/**
 * Check if the principal can access an event
 */
async function canAccessEvent(auth: AuthResult, event: typeof calendarEvents.$inferSelect): Promise<boolean> {
  const userId = auth.userId;

  // SEC-2/3 (D-OW-45): an event in a drive is that drive's content, so the drive's org sign-in policy is asked of the
  // credential BEFORE any identity shortcut — its creator and attendees included.
  if (event.driveId && !(await checkActorDriveAuthentication(actorFromAuth(auth), event.driveId)).allowed) {
    return false;
  }

  // Creator always has access (identity check) — including a scoped token
  // reading back a driveless event IT created: the token still acts on
  // behalf of its owner for a resource that belongs to that exact identity.
  if (event.createdById === userId) {
    return true;
  }

  // A drive-scoped token acts as an app member of its drives only: it gets no
  // identity power over a DIFFERENT user's PERSONAL (drive-less) events.
  if (!event.driveId && isScopedMCPAuth(auth)) {
    return false;
  }

  // Check if user is an attendee (identity check)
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
    return isUserMemberOfAnyEventDrive(actorFromAuth(auth), event);
  }

  return false;
}

/**
 * Check if the principal can edit an event (only creator or drive admin)
 */
async function canEditEvent(auth: AuthResult, event: typeof calendarEvents.$inferSelect): Promise<boolean> {
  // Creator always has edit access, including a scoped token editing a
  // driveless event it created itself.
  if (event.createdById === auth.userId) return true;
  // Scoped tokens have no identity power over a different user's personal
  // (drive-less) events.
  if (!event.driveId && isScopedMCPAuth(auth)) return false;
  if (event.driveId) return isPrincipalDriveOwnerOrAdmin(auth, event.driveId);
  return false;
}

/**
 * GET /api/calendar/events/[eventId]
 *
 * Get a single calendar event by ID
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ eventId: string }> }
) {
  const { eventId } = await context.params;
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) {
    return auth.error;
  }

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
    });

    if (!event) {
      return NextResponse.json({ error: 'Event not found' }, { status: 404 });
    }

    // Check MCP drive scope if event is drive-associated
    if (event.driveId) {
      const scopeError = checkMCPDriveScope(auth, event.driveId);
      if (scopeError) return scopeError;
    }

    // Check access
    const hasAccess = await canAccessEvent(auth, event);
    if (!hasAccess) {
      return deniedResponse(actorFromAuth(auth), event.driveId, NextResponse.json({ error: 'Access denied' }, { status: 403 }));
    }

    const [shownEvent] = await hideEventLinks(
      [event],
      viewableByPrincipal(auth),
      await getPrincipalDriveIds(auth, { includeUnlisted: true }),
    );

    return NextResponse.json(shownEvent);
  } catch (error) {
    loggers.api.error('Error fetching calendar event:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch calendar event' },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/calendar/events/[eventId]
 *
 * Update a calendar event
 */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ eventId: string }> }
) {
  const { eventId } = await context.params;
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) {
    return auth.error;
  }

  const userId = auth.userId;

  try {
    // Get existing event
    const event = await db.query.calendarEvents.findFirst({
      where: and(
        eq(calendarEvents.id, eventId),
        eq(calendarEvents.isTrashed, false)
      ),
    });

    if (!event) {
      return NextResponse.json({ error: 'Event not found' }, { status: 404 });
    }

    // Check MCP drive scope if event is drive-associated
    if (event.driveId) {
      const scopeError = checkMCPDriveScope(auth, event.driveId);
      if (scopeError) return scopeError;
    }

    // Check edit permission
    const canEdit = await canEditEvent(auth, event);
    if (!canEdit) {
      return deniedResponse(actorFromAuth(auth), event.driveId, NextResponse.json(
        { error: 'You do not have permission to edit this event' },
        { status: 403 }
      ));
    }

    const body = await request.json();
    const parseResult = updateEventSchema.safeParse(body);

    if (!parseResult.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parseResult.error.issues },
        { status: 400 }
      );
    }

    const data = parseResult.data;

    // Apply timezone-aware parsing for naive ISO datetimes: the provided
    // timezone, else the event's own stored timezone, else the caller's profile
    // (resolveTimezone), else UTC.
    //
    // The stored column is NOT NULL, so the profile tier is a guard rather than
    // a routine path — it costs no query when the event has a zone, and it keeps
    // the fallback chain identical to create's (#2404) instead of stopping one
    // tier short.
    const effectiveTimezone = await resolveTimezone(
      data.timezone?.trim() || event.timezone,
      userId,
    );
    const adjustedStartAt = (data.startAt && typeof body.startAt === 'string')
      ? parseDatetimeInTimezone(body.startAt, effectiveTimezone)
      : data.startAt;
    const adjustedEndAt = (data.endAt && typeof body.endAt === 'string')
      ? parseDatetimeInTimezone(body.endAt, effectiveTimezone)
      : data.endAt;

    // Validate dates if both are provided
    const newStartAt = adjustedStartAt ?? event.startAt;
    const newEndAt = adjustedEndAt ?? event.endAt;
    if (newEndAt <= newStartAt) {
      return NextResponse.json(
        { error: 'End date must be after start date' },
        { status: 400 }
      );
    }

    // Reject agent-trigger upserts on personal events; triggers require a
    // drive context so the executor can resolve agent / instruction / context
    // pages against a known drive.
    if (data.agentTrigger && !event.driveId) {
      return NextResponse.json(
        { error: 'Agent triggers require a drive event' },
        { status: 400 }
      );
    }

    // Pre-validate agent trigger before opening the event update tx so a bad
    // payload (off-drive agent / context page, missing prompt-or-instruction)
    // returns 400 without dirtying event state.
    if (data.agentTrigger && event.driveId) {
      try {
        await validateCalendarAgentTrigger(db, {
          driveId: event.driveId,
          agentTrigger: data.agentTrigger,
          canViewPage: (id) => canPrincipalViewPage(auth, id),
          isAgentClosed: (id) => isChatPageClosedTo(auth, id),
          calendarEventId: eventId,
        });
      } catch (err) {
        if (!(err instanceof AgentTriggerInputError)) throw err;
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
    }

    // Update the event, sync pending trigger time, AND apply agentTrigger
    // changes atomically. The trigger ops live inside the same tx so a
    // failure halfway through (e.g. workflow row blocked by another writer,
    // FK constraint surprise) rolls back the event update too — a partial
    // write where the title moved but the trigger didn't would be confusing
    // for the user and hard to retry safely.
    const [updatedEvent] = await db.transaction(async (tx) => {
      // [D-OW-33] ruling: an org-drive event made more visible (e.g. Private → Drive) loosens who reads it; refused
      // while the drive's org is lapsed, judged on the event row locked in this transaction. Narrowing still applies.
      if (data.visibility !== undefined && (await checkCalendarVisibilityMayLoosen(tx, eventId, data.visibility))) {
        throw new OrgLapsedError();
      }
      const result = await tx
        .update(calendarEvents)
        .set({
          title: data.title,
          description: data.description,
          location: data.location,
          startAt: adjustedStartAt,
          endAt: adjustedEndAt,
          allDay: data.allDay,
          // Persist the CANONICAL zone the request resolved to, not the raw
          // field. `" America/Chicago "` resolves and validates trimmed, and
          // `" "` resolves to the event's existing zone — writing the raw string
          // back would store a value nothing can schedule against. Absent stays
          // undefined, which Drizzle reads as "no change".
          timezone: data.timezone === undefined ? undefined : effectiveTimezone,
          recurrenceRule: data.recurrenceRule,
          visibility: data.visibility,
          color: data.color,
          pageId: data.pageId,
          updatedAt: new Date(),
        })
        .where(eq(calendarEvents.id, eventId))
        .returning();

      // Effective recurrence rule after the update (undefined = unchanged).
      const effectiveRecurrenceRule = data.recurrenceRule !== undefined
        ? data.recurrenceRule
        : event.recurrenceRule;

      // Apply agentTrigger changes inside the same tx so partial writes
      // can't leave the event mutated but the trigger out of sync.
      if (data.agentTrigger === null) {
        await removeCalendarTrigger(tx, eventId);
      } else if (data.agentTrigger && event.driveId) {
        await upsertCalendarTriggerWorkflowInTx(tx, {
          driveId: event.driveId,
          scheduledById: userId,
          calendarEventId: eventId,
          triggerAt: newStartAt,
          timezone: effectiveTimezone,
          agentTrigger: data.agentTrigger,
          recurrenceRule: effectiveRecurrenceRule,
          recurrenceExceptions: event.recurrenceExceptions ?? [],
        });
      } else if (data.agentTrigger === undefined && (adjustedStartAt || data.recurrenceRule !== undefined)) {
        // Caller didn't touch agentTrigger but timing/recurrence changed.
        // For recurring events: re-expand the full occurrence series.
        // For one-shot events: re-aim the single pending trigger row.
        await resyncCalendarTriggerTimings(
          tx,
          eventId,
          newStartAt,
          effectiveRecurrenceRule,
          event.recurrenceExceptions ?? [],
        );
      }

      return result;
    });

    // Fetch complete event with relations
    const completeEvent = await db.query.calendarEvents.findFirst({
      where: eq(calendarEvents.id, eventId),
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
    });

    // Get all attendee IDs and shared drive IDs for broadcasting
    const [attendees, allDriveIds] = await Promise.all([
      db.select({ userId: eventAttendees.userId })
        .from(eventAttendees)
        .where(eq(eventAttendees.eventId, eventId)),
      getAllDriveIdsForEvent(eventId),
    ]);

    // Broadcast event update to home drive + all shared drives
    await broadcastCalendarEvent({
      eventId,
      driveId: updatedEvent.driveId,
      operation: 'updated',
      userId,
      attendeeIds: attendees.map(a => a.userId),
      extraDriveIds: allDriveIds.slice(1), // skip home drive (index 0)
    });

    // Push update to Google Calendar (fire-and-forget)
    after(() => {
      pushEventUpdateToGoogle(userId, eventId).catch(err =>
        loggers.api.warn('Push update to Google failed', { eventId, error: err?.message })
      );
    });

    const [shownEvent] = completeEvent ? await hideEventLinks([completeEvent], viewableByPrincipal(auth)) : [];

    return NextResponse.json(shownEvent);
  } catch (error) {
    if (isOrgLapsedError(error)) return orgLapsedResponse();
    loggers.api.error('Error updating calendar event:', error as Error);
    return NextResponse.json(
      { error: 'Failed to update calendar event' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/calendar/events/[eventId]
 *
 * Soft delete a calendar event (move to trash)
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ eventId: string }> }
) {
  const { eventId } = await context.params;
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) {
    return auth.error;
  }

  const userId = auth.userId;

  try {
    // Get existing event
    const event = await db.query.calendarEvents.findFirst({
      where: and(
        eq(calendarEvents.id, eventId),
        eq(calendarEvents.isTrashed, false)
      ),
    });

    if (!event) {
      return NextResponse.json({ error: 'Event not found' }, { status: 404 });
    }

    // Check MCP drive scope if event is drive-associated
    if (event.driveId) {
      const scopeError = checkMCPDriveScope(auth, event.driveId);
      if (scopeError) return scopeError;
    }

    // Check edit permission
    const canEdit = await canEditEvent(auth, event);
    if (!canEdit) {
      return deniedResponse(actorFromAuth(auth), event.driveId, NextResponse.json(
        { error: 'You do not have permission to delete this event' },
        { status: 403 }
      ));
    }

    // Get all attendee IDs and shared drive IDs before deletion for broadcasting
    const [attendees, allDriveIds] = await Promise.all([
      db.select({ userId: eventAttendees.userId })
        .from(eventAttendees)
        .where(eq(eventAttendees.eventId, eventId)),
      getAllDriveIdsForEvent(eventId),
    ]);

    // Delete from Google Calendar before soft-deleting locally (fire-and-forget)
    after(() => {
      pushEventDeleteToGoogle(userId, eventId).catch(err =>
        loggers.api.warn('Push delete to Google failed', { eventId, error: err?.message })
      );
    });

    // Soft delete the event
    await db
      .update(calendarEvents)
      .set({
        isTrashed: true,
        trashedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(calendarEvents.id, eventId));

    // Broadcast event deletion to home drive + all shared drives
    await broadcastCalendarEvent({
      eventId,
      driveId: event.driveId,
      operation: 'deleted',
      userId,
      attendeeIds: attendees.map(a => a.userId),
      extraDriveIds: allDriveIds.slice(1), // skip home drive (index 0)
    });

    auditRequest(request, { eventType: 'data.delete', userId: auth.userId, resourceType: 'event', resourceId: eventId });

    return NextResponse.json({ success: true });
  } catch (error) {
    loggers.api.error('Error deleting calendar event:', error as Error);
    return NextResponse.json(
      { error: 'Failed to delete calendar event' },
      { status: 500 }
    );
  }
}
