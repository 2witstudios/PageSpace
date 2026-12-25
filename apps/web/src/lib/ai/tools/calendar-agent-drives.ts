import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { calendarEventDrives } from '@pagespace/db/schema/calendar';
import { drives, pages } from '@pagespace/db/schema/core';
import { canUserViewPage, getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';
import type { ReadViewablePages } from '@/lib/auth/viewable-pages';
import type { ToolExecutionContext } from '../core/types';
import { canActorViewPage, drivesOfActingAgent, getAgentPageId, isConfinedRun, isMcpScoped, resolveActingAgentId, toolActor, viewableByActor } from './actor-permissions';

/**
 * What the calendar tools let a page agent reach: a drive it belongs to, as far as the person it acts for may. The
 * person's own rules are the tools'; this adds the agent's, and changes nothing for any other caller. Events in no
 * drive are the person's own: a run with the whole account has them, one limited to drives does not, unless it is a
 * scheduled or triggered run of an agent in the person's own Home.
 */

type EventInDrive = { id: string; driveId: string | null };

export const agentIsInDrive = async (context: ToolExecutionContext, driveId: string): Promise<boolean> =>
  (await drivesOfActingAgent(context, [driveId])).length > 0;

/** Whether this run was started by the event's own trigger. It may read and update that one event wherever it is. */
export const isOwnRunEvent = (context: ToolExecutionContext, event: { id: string }): boolean =>
  context.triggeredByEventId === event.id;

/** Whether the run's agent lives in the Home of the person it runs for. Read from the database, by the page the server set. */
async function runsInOwnHome(context: ToolExecutionContext): Promise<boolean> {
  const agentPageId = getAgentPageId(context);
  if (!agentPageId) return false;
  const [home] = await db
    .select({ id: drives.id })
    .from(pages)
    .innerJoin(drives, eq(drives.id, pages.driveId))
    .where(and(eq(pages.id, agentPageId), eq(drives.kind, 'HOME'), eq(drives.ownerId, context.userId)))
    .limit(1);
  return home !== undefined;
}

/** Whether a scheduled or triggered run is kept from the person's events in no drive: all are but those of an agent in their own Home. */
const runMissesPersonalEvents = async (context: ToolExecutionContext): Promise<boolean> =>
  isConfinedRun(context) && !(await runsInOwnHome(context));

/** Whether the event is in no drive and so closed to a run limited to drives, by its key or by its schedule. */
export const isClosedPersonalEvent = async (context: ToolExecutionContext, event: { driveId: string | null }): Promise<boolean> =>
  event.driveId === null && (isMcpScoped(context) || runMissesPersonalEvents(context));

/** The same where a drive-limited key keeps its person's events (lists, free/busy, RSVP): only a scheduled or triggered run is refused. */
export const isPersonalEventClosedToRun = async (context: ToolExecutionContext, event: { driveId: string | null }): Promise<boolean> =>
  event.driveId === null && runMissesPersonalEvents(context);

/** Whether the caller may change an event of this drive: an event is its home drive's, wherever else it is shared. */
export const agentMayChangeEvent = async (context: ToolExecutionContext, event: { driveId: string | null }): Promise<boolean> =>
  event.driveId === null || agentIsInDrive(context, event.driveId);

/**
 * The events that are in a drive of the agent's, whether that is their home or one they are shared into, and the one
 * whose trigger started the run. Events in no drive are left out where the run is kept from them.
 */
export async function eventsOpenToAgent<T extends EventInDrive>(context: ToolExecutionContext, found: T[]): Promise<T[]> {
  const personalClosed = found.some((event) => event.driveId === null) && (await runMissesPersonalEvents(context));
  const events = personalClosed ? found.filter((event) => event.driveId !== null || isOwnRunEvent(context, event)) : found;
  const inDrives = events.filter((event) => event.driveId !== null);
  if (inDrives.length === 0 || !(await resolveActingAgentId(context))) return events;

  const shares = await db
    .select({ eventId: calendarEventDrives.eventId, driveId: calendarEventDrives.driveId })
    .from(calendarEventDrives)
    .where(inArray(calendarEventDrives.eventId, inDrives.map((event) => event.id)));
  const placed = [...inDrives.map((event) => ({ eventId: event.id, driveId: event.driveId as string })), ...shares];
  const own = new Set(await drivesOfActingAgent(context, [...new Set(placed.map(({ driveId }) => driveId))]));
  const open = new Set(placed.filter(({ driveId }) => own.has(driveId)).map(({ eventId }) => eventId));
  return events.filter((event) => event.driveId === null || open.has(event.id) || isOwnRunEvent(context, event));
}

/** The events without the id of a home drive the agent is not in: it reached them through a drive they are shared into. */
export async function hideHomeDrives<T extends EventInDrive>(
  context: ToolExecutionContext,
  events: T[],
): Promise<Array<Omit<T, 'driveId'> & { driveId?: string | null }>> {
  const homes = [...new Set(events.flatMap((event) => (event.driveId ? [event.driveId] : [])))];
  const own = new Set(await drivesOfActingAgent(context, homes));
  return events.map((event) => (event.driveId === null || own.has(event.driveId) ? event : { ...event, driveId: undefined }));
}

/** Whether the caller can view a page a trigger names; for a page agent, the person it acts for must too. */
export async function canViewCalendarPage(context: ToolExecutionContext, pageId: string): Promise<boolean> {
  if (!(await canActorViewPage(context, pageId))) return false;
  return !(await resolveActingAgentId(context)) || canUserViewPage(toolActor(context), pageId);
}

/** Whether the caller may link this page to an event. Only a page agent is asked. */
export const agentMayLinkPage = async (context: ToolExecutionContext, pageId: string): Promise<boolean> =>
  !(await resolveActingAgentId(context)) || canViewCalendarPage(context, pageId);

/** `canViewCalendarPage` for the pages linked to a list of events. */
export const viewableInCalendar = (context: ToolExecutionContext): ReadViewablePages => {
  const byActor = viewableByActor(context);
  return async (pageIds) => {
    const viewable = [...(await byActor(pageIds))];
    if (viewable.length === 0 || !(await resolveActingAgentId(context))) return new Set(viewable);
    const permissions = await getBatchPagePermissions(toolActor(context), viewable);
    return new Set(viewable.filter((id) => permissions.get(id)?.canView));
  };
};
