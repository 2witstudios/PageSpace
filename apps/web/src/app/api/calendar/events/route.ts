import { NextResponse, after } from 'next/server';
import { z } from 'zod';
import { db } from '@pagespace/db/db'
import { eq, and, or, gte, lte, inArray, isNull, isNotNull, asc } from '@pagespace/db/operators'
import { calendarEvents, eventAttendees, calendarEventDrives } from '@pagespace/db/schema/calendar'
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers'
import { workflows } from '@pagespace/db/schema/workflows';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { desc } from '@pagespace/db/operators';
import { upsertCalendarTriggerWorkflowInTx, validateCalendarAgentTrigger } from '@/lib/workflows/calendar-trigger-helpers';
import { AgentTriggerInputError } from '@/lib/workflows/agent-trigger-shared';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { authenticateRequestWithOptions, isAuthError, checkMCPDriveScope, checkMCPCreateScope, isPrincipalDriveMember, getPrincipalDriveIds, canPrincipalViewPage, isScopedMCPAuth } from '@/lib/auth';
import { viewableByPrincipal } from '@/lib/auth/viewable-pages';
import { hideEventLinks } from '@/lib/calendar/hide-event-links';
import { broadcastCalendarEvent } from '@/lib/websocket/calendar-events';
import { pushEventToGoogle } from '@/lib/integrations/google-calendar/push-service';
import { parseDatetimeInTimezone } from '@/lib/ai/core/timestamp-utils';
import { resolveTimezone } from '@/lib/ai/core/personalization-utils';
import { absoluteInstant } from '@/lib/validation/date-params';
import { expandRecurringEvents } from '@/lib/workflows/recurrence-utils';
import { CronExpressionParser } from 'cron-parser';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { filterDrivesForActor } from '@pagespace/lib/permissions/actor-authentication';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

// Query parameters for listing events. The range bounds are absolute instants,
// not wall-clock times — see `absoluteInstant`; an event's own start/end is the
// opposite case and gets read in the event's timezone below.
const listQuerySchema = z.object({
  context: z.enum(['user', 'drive']).default('user'),
  driveId: z.string().optional(),
  startDate: absoluteInstant,
  endDate: absoluteInstant,
  includePersonal: z.coerce.boolean().default(true),
});

// Schema for creating an event
const createEventSchema = z.object({
  driveId: z.string().nullable().optional(),
  pageId: z.string().nullable().optional(),
  title: z.string().min(1).max(500),
  description: z.string().max(10000).nullable().optional(),
  location: z.string().max(1000).nullable().optional(),
  startAt: z.coerce.date(),
  endAt: z.coerce.date(),
  allDay: z.boolean().default(false),
  // Deliberately optional, NOT `.default('UTC')`: the route resolves an absent
  // timezone against the caller's profile (resolveTimezone), and a default here
  // would erase the difference between "omitted" and "explicitly UTC" before the
  // handler could tell them apart.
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
  visibility: z.enum(['DRIVE', 'ATTENDEES_ONLY', 'PRIVATE']).default('DRIVE'),
  color: z.string().default('default'),
  attendeeIds: z.array(z.string()).optional(),
  agentTrigger: z.object({
    agentPageId: z.string(),
    prompt: z.string().trim().max(10000).optional(),
    instructionPageId: z.string().nullable().optional(),
    contextPageIds: z.array(z.string()).max(10).optional(),
  }).refine(
    (data) => Boolean(data.prompt) || Boolean(data.instructionPageId),
    { message: 'agentTrigger needs either a prompt or an instructionPageId' },
  ).optional(),
});

/**
 * Returns the set of calendarEventIds that have an agent trigger row.
 *
 * Cancellation is now expressed as a workflow_runs row with
 * status='cancelled' rather than a column on calendarTriggers, so
 * "has an active trigger" simplifies to "has a calendar_triggers row".
 * If the trigger row is removed (event hard-deleted, cascade) it stops
 * appearing here.
 */
async function getTriggeredEventIds(eventIds: string[]): Promise<Set<string>> {
  if (eventIds.length === 0) return new Set();
  const rows = await db
    .select({ calendarEventId: calendarTriggers.calendarEventId })
    .from(calendarTriggers)
    .where(inArray(calendarTriggers.calendarEventId, eventIds));
  return new Set(rows.map(r => r.calendarEventId).filter((id): id is string => id !== null));
}

/**
 * Expand workflow schedules into virtual calendar events within a date range.
 * expandRecurringEvents is imported from recurrence-utils.
 * - Cron workflows: expand cron expression into future occurrences
 * - Past actual runs (any source): join workflow_runs and surface each fire
 *   that landed inside the requested window.
 */
async function getWorkflowVirtualEvents(driveIds: string[], startDate: Date, endDate: Date) {
  if (driveIds.length === 0) return [];

  const enabledWorkflows = await db
    .select({
      id: workflows.id,
      name: workflows.name,
      cronExpression: workflows.cronExpression,
      timezone: workflows.timezone,
      driveId: workflows.driveId,
      triggerType: workflows.triggerType,
    })
    .from(workflows)
    .where(
      and(
        inArray(workflows.driveId, driveIds),
        eq(workflows.isEnabled, true)
      )
    );

  const virtualEvents: Array<{
    id: string;
    title: string;
    startAt: Date;
    endAt: Date;
    allDay: boolean;
    source: 'workflow';
    workflowId: string;
    driveId: string;
    color: string;
    triggerType?: string;
  }> = [];

  // Past actual runs come from workflow_runs (joined to enabled workflows in
  // the requested drives). One row per fire — covers every source domain.
  // Skip 'cancelled' rows: those are audit-only markers for triggers that
  // never executed (event trashed, event deleted), so they shouldn't render
  // as workflow events on the calendar.
  if (enabledWorkflows.length > 0) {
    const workflowIds = enabledWorkflows.map(w => w.id);
    const workflowMap = new Map(enabledWorkflows.map(w => [w.id, w]));

    const recentRuns = await db
      .select({
        runId: workflowRuns.id,
        workflowId: workflowRuns.workflowId,
        startedAt: workflowRuns.startedAt,
      })
      .from(workflowRuns)
      .where(and(
        inArray(workflowRuns.workflowId, workflowIds),
        inArray(workflowRuns.status, ['running', 'success', 'error']),
        gte(workflowRuns.startedAt, startDate),
        lte(workflowRuns.startedAt, endDate),
      ))
      .orderBy(desc(workflowRuns.startedAt))
      .limit(500);

    for (const run of recentRuns) {
      const wf = workflowMap.get(run.workflowId);
      if (!wf) continue;
      virtualEvents.push({
        id: `workflow-run-${run.runId}`,
        title: `Workflow: ${wf.name}`,
        startAt: run.startedAt,
        endAt: new Date(run.startedAt.getTime() + 5 * 60 * 1000),
        allDay: false,
        source: 'workflow',
        workflowId: wf.id,
        driveId: wf.driveId,
        color: 'amber',
        triggerType: wf.triggerType,
      });
    }
  }

  // Future occurrences come from cron expansion. Anchor at max(now, startDate)
  // so completed runs in the requested window aren't double-emitted (once as
  // a real run above, once as a scheduled occurrence here). When the window
  // is fully in the future, this is a no-op vs the original behavior.
  const expansionAnchor = new Date(Math.max(Date.now(), startDate.getTime()));
  for (const wf of enabledWorkflows) {
    if (wf.triggerType !== 'cron' || !wf.cronExpression) continue;
    try {
      // cron-parser next() is exclusive of currentDate, so back up 1ms
      // to include occurrences exactly at the anchor.
      const interval = CronExpressionParser.parse(wf.cronExpression, {
        tz: wf.timezone,
        currentDate: new Date(expansionAnchor.getTime() - 1),
        endDate: endDate,
      });

      let count = 0;
      while (interval.hasNext() && count < 100) {
        const next = interval.next().toDate();
        if (next > endDate) break;
        virtualEvents.push({
          id: `workflow-${wf.id}-${next.getTime()}`,
          title: `Workflow: ${wf.name}`,
          startAt: next,
          endAt: new Date(next.getTime() + 5 * 60 * 1000),
          allDay: false,
          source: 'workflow',
          workflowId: wf.id,
          driveId: wf.driveId,
          color: 'purple',
          triggerType: 'cron',
        });
        count++;
      }
    } catch (err) {
      loggers.api.warn(`Failed to parse cron for workflow ${wf.id}:`, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  return virtualEvents;
}

/**
 * GET /api/calendar/events
 *
 * Fetch calendar events based on context:
 * - user: All events the user can see (personal + attending + drive events)
 * - drive: Events in a specific drive
 */
export async function GET(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) {
    return auth.error;
  }

  const userId = auth.userId;
  const { searchParams } = new URL(request.url);

  try {
    const parseResult = listQuerySchema.safeParse({
      context: searchParams.get('context') ?? 'user',
      driveId: searchParams.get('driveId') ?? undefined,
      startDate: searchParams.get('startDate'),
      endDate: searchParams.get('endDate'),
      includePersonal: searchParams.get('includePersonal') ?? 'true',
    });

    if (!parseResult.success) {
      return NextResponse.json(
        { error: parseResult.error.issues.map(i => i.message).join('. ') },
        { status: 400 }
      );
    }

    const params = parseResult.data;

    if (params.context === 'drive') {
      if (!params.driveId) {
        return NextResponse.json(
          { error: 'driveId is required for drive context' },
          { status: 400 }
        );
      }

      // Check MCP drive scope
      const scopeError = checkMCPDriveScope(auth, params.driveId);
      if (scopeError) return scopeError;

      const canView = await isPrincipalDriveMember(auth, params.driveId);
      if (!canView) {
        return deniedResponse(actorFromAuth(auth), params.driveId, NextResponse.json(
          { error: 'Unauthorized - you do not have access to this drive' },
          { status: 403 }
        ));
      }

      // Fetch events shared into this drive via the junction table
      const sharedRows = await db
        .select({ eventId: calendarEventDrives.eventId })
        .from(calendarEventDrives)
        .where(eq(calendarEventDrives.driveId, params.driveId));
      const sharedEventIds = sharedRows.map(r => r.eventId);

      // Drive-or-shared condition (reused for both attendee and event queries)
      const driveOrSharedCondition = sharedEventIds.length > 0
        ? or(eq(calendarEvents.driveId, params.driveId), inArray(calendarEvents.id, sharedEventIds))
        : eq(calendarEvents.driveId, params.driveId);

      // Get event IDs where user is an attendee (for ATTENDEES_ONLY events)
      // Covers both home-drive events and shared events.
      const attendeeEventsInDrive = await db
        .select({ eventId: eventAttendees.eventId })
        .from(eventAttendees)
        .innerJoin(calendarEvents, eq(calendarEvents.id, eventAttendees.eventId))
        .where(
          and(
            eq(eventAttendees.userId, userId),
            driveOrSharedCondition,
          )
        );
      const attendeeEventIdsInDrive = attendeeEventsInDrive.map(e => e.eventId);

      // Fetch drive events within date range, respecting visibility:
      // - DRIVE: visible to all drive members (including shared drives)
      // - ATTENDEES_ONLY: only visible to creator or attendees
      // - PRIVATE: only visible to creator
      // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
      const events = await db.query.calendarEvents.findMany({
        where: and(
          driveOrSharedCondition,
          eq(calendarEvents.isTrashed, false),
          // Include recurring events that started before the window (they may
          // have occurrences inside it); non-recurring must overlap normally.
          or(
            and(
              lte(calendarEvents.startAt, params.endDate),
              gte(calendarEvents.endAt, params.startDate),
            ),
            and(
              isNotNull(calendarEvents.recurrenceRule),
              lte(calendarEvents.startAt, params.endDate),
            ),
          ),
          or(
            // DRIVE visibility - visible to all drive members
            eq(calendarEvents.visibility, 'DRIVE'),
            // PRIVATE - only creator can see
            and(
              eq(calendarEvents.visibility, 'PRIVATE'),
              eq(calendarEvents.createdById, userId)
            ),
            // ATTENDEES_ONLY - creator or attendee can see
            and(
              eq(calendarEvents.visibility, 'ATTENDEES_ONLY'),
              or(
                eq(calendarEvents.createdById, userId),
                attendeeEventIdsInDrive.length > 0
                  ? inArray(calendarEvents.id, attendeeEventIdsInDrive)
                  : eq(calendarEvents.id, '__never_match__') // No attendee events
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
        orderBy: [asc(calendarEvents.startAt)],
      });

      // Annotate events with agent trigger presence
      const triggeredIds = await getTriggeredEventIds(events.map(e => e.id));
      const shownEvents = await hideEventLinks(events, viewableByPrincipal(auth));
      const annotatedEvents = expandRecurringEvents(
        shownEvents.map(e => ({ ...e, hasAgentTrigger: triggeredIds.has(e.id) })),
        params.startDate,
        params.endDate,
      );

      // Append workflow virtual events
      const workflowEvents = await getWorkflowVirtualEvents([params.driveId], params.startDate, params.endDate);

      return NextResponse.json({ events: annotatedEvents, workflowEvents });
    }

    // User context: aggregate events from all sources. User parity: any drive
    // member sees DRIVE-visible events, so the principal's membership universe
    // is the gate (every scoped row requires the owner to still be a member: getPrincipalDriveIds).
    const driveIds = await getPrincipalDriveIds(auth);

    // Build conditions for user's visible events:
    // 1. Personal events (driveId is null, created by user)
    // 2. Events in accessible drives (with DRIVE visibility)
    // 3. Events where user is an attendee
    const conditions = [];

    // Personal events. Identity-scoped to the caller (createdById = userId),
    // so this is safe even for a drive-scoped token: it can only ever see its
    // own personal events this way, never another user's.
    if (params.includePersonal) {
      conditions.push(
        and(
          isNull(calendarEvents.driveId),
          eq(calendarEvents.createdById, userId)
        )
      );
    }

    // Drive events (home drive ownership or shared via junction table)
    if (driveIds.length > 0) {
      conditions.push(
        and(
          inArray(calendarEvents.driveId, driveIds),
          eq(calendarEvents.visibility, 'DRIVE')
        )
      );

      // Events shared into any of the user's drives via junction table
      const sharedIntoUserDrives = await db
        .select({ eventId: calendarEventDrives.eventId })
        .from(calendarEventDrives)
        .where(inArray(calendarEventDrives.driveId, driveIds));
      const sharedIntoUserEventIds = [...new Set(sharedIntoUserDrives.map(r => r.eventId))];
      if (sharedIntoUserEventIds.length > 0) {
        conditions.push(
          and(
            inArray(calendarEvents.id, sharedIntoUserEventIds),
            eq(calendarEvents.visibility, 'DRIVE'),
          )
        );
      }
    }

    // Get event IDs where user is an attendee
    const attendeeEvents = await db
      .select({ eventId: eventAttendees.eventId })
      .from(eventAttendees)
      .where(eq(eventAttendees.userId, userId));

    const attendeeEventIds = attendeeEvents.map(e => e.eventId);
    if (attendeeEventIds.length > 0) {
      conditions.push(inArray(calendarEvents.id, attendeeEventIds));
    }

    if (conditions.length === 0) {
      return NextResponse.json({ events: [] });
    }

    // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
    const events = await db.query.calendarEvents.findMany({
      where: and(
        or(...conditions),
        eq(calendarEvents.isTrashed, false),
        // Include recurring events that started before the window (they may
        // have occurrences inside it); non-recurring must overlap normally.
        or(
          and(
            lte(calendarEvents.startAt, params.endDate),
            gte(calendarEvents.endAt, params.startDate),
          ),
          and(
            isNotNull(calendarEvents.recurrenceRule),
            lte(calendarEvents.startAt, params.endDate),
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
      orderBy: [asc(calendarEvents.startAt)],
    });

    // Scoped keys: the attendee branch above is identity-derived and can
    // surface drive events outside the key's drive universe. Cap drive events
    // at the principal's drives — mirrors the calendar tools. A driveless
    // event the token's own user created is exempt from that cap (it has no
    // drive to be out-of-scope of, and the token still acts on behalf of that
    // exact identity) — but a driveless event belonging to a DIFFERENT user
    // (reachable only via the attendee branch) stays capped out.
    const principalDriveIdSet = new Set(driveIds);
    const scopedEvents = isScopedMCPAuth(auth)
      ? events.filter((e) =>
          (e.driveId !== null && principalDriveIdSet.has(e.driveId)) ||
          (e.driveId === null && e.createdById === userId)
        )
      : events;
    // SEC-2/3 (D-OW-45): the attendee branch is identity-derived, so it can surface an event in an org drive whose
    // sign-in policy this credential fails. An event in a drive is that drive's content: drop it here.
    const signedInDrives = await filterDrivesForActor(
      actorFromAuth(auth),
      [...new Set(scopedEvents.flatMap((e) => (e.driveId ? [e.driveId] : [])))],
    );
    const visibleEvents = scopedEvents.filter((e) => e.driveId === null || signedInDrives.has(e.driveId));

    // Annotate events with agent trigger presence
    const triggeredIds = await getTriggeredEventIds(visibleEvents.map(e => e.id));
    const shownEvents = await hideEventLinks(
      visibleEvents,
      viewableByPrincipal(auth),
      await getPrincipalDriveIds(auth, { includeUnlisted: true }),
    );
    const annotatedEvents = expandRecurringEvents(
      shownEvents.map(e => ({ ...e, hasAgentTrigger: triggeredIds.has(e.id) })),
      params.startDate,
      params.endDate,
    );

    // Append workflow virtual events
    const workflowEvents = await getWorkflowVirtualEvents(driveIds, params.startDate, params.endDate);

    return NextResponse.json({ events: annotatedEvents, workflowEvents });
  } catch (error) {
    loggers.api.error('Error fetching calendar events:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch calendar events' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/calendar/events
 *
 * Create a new calendar event
 */
export async function POST(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) {
    return auth.error;
  }

  const userId = auth.userId;

  try {
    const body = await request.json();
    const parseResult = createEventSchema.safeParse(body);

    if (!parseResult.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parseResult.error.issues },
        { status: 400 }
      );
    }

    const data = parseResult.data;

    // Explicit body value wins, else the caller's profile timezone, else UTC —
    // the same resolution the task and trigger routes use, so "tomorrow at 7pm"
    // means one instant across the API rather than one per endpoint.
    const timezone = await resolveTimezone(data.timezone, userId);

    // Read the datetimes in the resolved timezone: "2026-02-19T19:00:00" with
    // "America/Chicago" is 7pm Central, not 7pm UTC. Absolute values are
    // unaffected — the zod-coerced value already agrees with them.
    const startAt = typeof body.startAt === 'string'
      ? parseDatetimeInTimezone(body.startAt, timezone)
      : data.startAt;
    const endAt = typeof body.endAt === 'string'
      ? parseDatetimeInTimezone(body.endAt, timezone)
      : data.endAt;

    // Check MCP create scope (scoped tokens can only create in their allowed drives).
    // Only applies when a driveId is actually supplied — checkMCPCreateScope treats a
    // null targetDriveId as "creating a brand-new drive" (its real caller is POST
    // /api/drives). A personal (driveless) event isn't scoped to any drive, so a
    // scoped token may always create one for its own user.
    if (data.driveId) {
      const createScopeError = checkMCPCreateScope(auth, data.driveId);
      if (createScopeError) return createScopeError;
    }

    // Validate drive access if driveId is provided
    if (data.driveId) {
      // User parity: any accepted member may create drive events; the principal
      // membership check applies the same rule to keys (explicit MEMBER roles
      // included — a member user could do this, so a member key can too).
      const canAccess = await isPrincipalDriveMember(auth, data.driveId);
      if (!canAccess) {
        return deniedResponse(actorFromAuth(auth), data.driveId, NextResponse.json(
          { error: 'Unauthorized - you do not have access to this drive' },
          { status: 403 }
        ));
      }
    }

    // Validate end date is after start date
    if (endAt <= startAt) {
      return NextResponse.json(
        { error: 'End date must be after start date' },
        { status: 400 }
      );
    }

    // Validate agent trigger before any DB writes
    let agentPageId: string | undefined;
    if (data.agentTrigger) {
      if (!data.driveId) {
        return NextResponse.json(
          { error: 'Agent triggers require a drive event' },
          { status: 400 }
        );
      }
      try {
        const validated = await validateCalendarAgentTrigger(db, {
          driveId: data.driveId,
          agentTrigger: data.agentTrigger,
          canViewPage: (id) => canPrincipalViewPage(auth, id),
        });
        agentPageId = validated.agentPageId;
      } catch (err) {
        if (!(err instanceof AgentTriggerInputError)) throw err;
        return NextResponse.json({ error: err.message }, { status: 400 });
      }

      const canViewAgent = await canPrincipalViewPage(auth, agentPageId);
      if (!canViewAgent) {
        return NextResponse.json(
          { error: 'Agent not found in this drive' },
          { status: 400 }
        );
      }
    }

    // Validate attendees constraints
    const otherAttendees = (data.attendeeIds ?? []).filter(id => id !== userId);
    if (otherAttendees.length > 0) {
      // PRIVATE events cannot have additional attendees
      if (data.visibility === 'PRIVATE') {
        return NextResponse.json(
          { error: 'Private events cannot have attendees other than the creator' },
          { status: 400 }
        );
      }

      // For drive events, verify all proposed attendees are drive members.
      // Uses getDriveRecipientUserIds (includes drive owner) since the event
      // has no junction rows yet — getAllMemberUserIdsForEvent would add no
      // shared-drive members for a brand-new event.
      if (data.driveId) {
        const memberIds = await getDriveRecipientUserIds(data.driveId);
        const memberSet = new Set(memberIds);
        const nonMembers = otherAttendees.filter(id => !memberSet.has(id));

        if (nonMembers.length > 0) {
          return NextResponse.json(
            { error: 'All attendees must be members of the drive', nonMemberCount: nonMembers.length },
            { status: 400 }
          );
        }
      }
    }

    // Create event, attendees, and optional agent trigger atomically
    const event = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(calendarEvents)
        .values({
          driveId: data.driveId ?? null,
          createdById: userId,
          pageId: data.pageId ?? null,
          title: data.title,
          description: data.description ?? null,
          location: data.location ?? null,
          startAt,
          endAt,
          allDay: data.allDay,
          // Store the RESOLVED zone, not the raw body field: the column is the
          // event's own timezone from here on (PATCH and rendering read it back),
          // so letting it fall to the schema default would re-introduce the bug
          // on the next edit.
          timezone,
          recurrenceRule: data.recurrenceRule ?? null,
          visibility: data.visibility,
          color: data.color,
          updatedAt: new Date(),
        })
        .returning();

      await tx.insert(eventAttendees).values({
        eventId: created.id,
        userId: userId,
        status: 'ACCEPTED',
        isOrganizer: true,
        respondedAt: new Date(),
      });

      if (data.attendeeIds && data.attendeeIds.length > 0) {
        const others = data.attendeeIds.filter(id => id !== userId);
        if (others.length > 0) {
          await tx.insert(eventAttendees).values(
            others.map(attendeeId => ({
              eventId: created.id,
              userId: attendeeId,
              status: 'PENDING' as const,
              isOrganizer: false,
            }))
          );
        }
      }

      if (data.agentTrigger && agentPageId && data.driveId) {
        await upsertCalendarTriggerWorkflowInTx(tx, {
          driveId: data.driveId,
          scheduledById: userId,
          calendarEventId: created.id,
          triggerAt: startAt,
          timezone,
          agentTrigger: {
            agentPageId,
            prompt: data.agentTrigger.prompt,
            instructionPageId: data.agentTrigger.instructionPageId ?? null,
            contextPageIds: data.agentTrigger.contextPageIds ?? [],
          },
          recurrenceRule: data.recurrenceRule ?? null,
          recurrenceExceptions: [],
        });
      }

      return created;
    });

    // Fetch the complete event with relations (read after committed transaction)
    const completeEvent = await db.query.calendarEvents.findFirst({
      where: eq(calendarEvents.id, event.id),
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

    // Broadcast event creation
    await broadcastCalendarEvent({
      eventId: event.id,
      driveId: data.driveId ?? null,
      operation: 'created',
      userId,
      attendeeIds: [userId, ...(data.attendeeIds ?? [])],
    });

    // Push to Google Calendar (fire-and-forget)
    after(() => {
      pushEventToGoogle(userId, event.id).catch(err =>
        loggers.api.warn('Push to Google failed', { eventId: event.id, error: err?.message })
      );
    });

    auditRequest(request, { eventType: 'data.write', userId: auth.userId, resourceType: 'event', resourceId: event.id, details: { driveId: data.driveId } });

    const [shownEvent] = completeEvent ? await hideEventLinks([completeEvent], viewableByPrincipal(auth)) : [];

    return NextResponse.json(shownEvent, { status: 201 });
  } catch (error) {
    loggers.api.error('Error creating calendar event:', error as Error);
    return NextResponse.json(
      { error: 'Failed to create calendar event' },
      { status: 500 }
    );
  }
}
