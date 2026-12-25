import { db } from '@pagespace/db/db';
import { and, eq, gt, inArray, isNull, ne, or } from '@pagespace/db/operators';
import { calendarEventDrives } from '@pagespace/db/schema/calendar';
import { drives, pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import { checkActorDriveAuthentication } from '@pagespace/lib/permissions/actor-authentication';
import { isDriveLead } from '@pagespace/lib/permissions/drive-relationship';
import { allowsSomething } from '@pagespace/lib/permissions/others-access';
import { canUserViewPage, getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';
import { getAllDriveIdsForEvent } from '@pagespace/lib/services/calendar-event-drive-service';
import type { ReadViewablePages } from '@/lib/auth/viewable-pages';
import type { ToolExecutionContext } from '../core/types';
import { canActorViewPage, confinedRunDrives, driveReadableByModel, drivesOfActingAgent, filterDriveIdsByAppTokenScope, getAgentPageId, isMcpScoped, nullableDriveDeniedForActor, resolveActingAgentId, toolActor, viewableByActor } from './actor-permissions';

/**
 * What the calendar tools let a page agent reach: a drive it belongs to, as far as the person it acts for may. The
 * person's own rules are the tools'; this adds the agent's, and changes nothing for any other caller. Events in no
 * drive are the person's own, and `missesPersonalEvents` says which runs go without them.
 */

type EventInDrive = { id: string; driveId: string | null };

export const agentIsInDrive = async (context: ToolExecutionContext, driveId: string): Promise<boolean> =>
  (await drivesOfActingAgent(context, [driveId])).length > 0;

/** Whether this run was started by the event's own trigger. It may read and update that one event wherever it is. */
export const isOwnRunEvent = (context: ToolExecutionContext, event: { id: string }): boolean =>
  context.triggeredByEventId === event.id;

/**
 * Whether the run's agent lives in the Home of the person it runs for, the run works in that Home alone, and nobody
 * else holds a grant on the agent's page (one moved into a Home earlier may still have some; a row that allows nothing
 * is a denial and does not count). A consulted agent runs under the page of the agent that asked, so that page is the one
 * judged. Read from the database on each call.
 */
async function runsInOwnHome(context: ToolExecutionContext, runDrives: readonly string[]): Promise<boolean> {
  const agentPageId = getAgentPageId(context);
  const [driveId, ...others] = new Set(runDrives);
  if (!agentPageId || !driveId || others.length > 0) return false;
  const [home] = await db
    .select({ ownerId: drives.ownerId, sharedWith: pagePermissions.id })
    .from(pages)
    .innerJoin(drives, eq(drives.id, pages.driveId))
    .leftJoin(pagePermissions, and(
      eq(pagePermissions.pageId, pages.id),
      ne(pagePermissions.userId, context.userId),
      allowsSomething(),
      or(isNull(pagePermissions.expiresAt), gt(pagePermissions.expiresAt, new Date())),
    ))
    .where(and(eq(pages.id, agentPageId), eq(drives.id, driveId), eq(drives.kind, 'HOME')))
    .limit(1);
  return home !== undefined && isDriveLead(context.userId, home) && home.sharedWith === null;
}

/**
 * Whether the run goes without the person's events in no drive: a scheduled or triggered run does, unless it is one of
 * their own Home (`runsInOwnHome`), and so does someone else's Imago. To such a run these events do not exist.
 */
export async function missesPersonalEvents(context: ToolExecutionContext): Promise<boolean> {
  const runDrives = confinedRunDrives(context);
  if (runDrives !== null && !(await runsInOwnHome(context, runDrives))) return true;
  return nullableDriveDeniedForActor(context, null);
}

/** What an answer adds for a run that `missesPersonalEvents`. */
export const PERSONAL_EVENTS_NOTE = 'Personal events are not included.';

/** Whether the event is in no drive and so not a drive-limited key's to open or change. Its lists, free time and RSVP keep it. */
export const isClosedToKey = (context: ToolExecutionContext, event: { driveId: string | null }): boolean =>
  event.driveId === null && isMcpScoped(context);

/**
 * Whether the event's drives let this credential and model reach it, before anyone asks what the person may do. An event
 * in no drive has nothing to ask here.
 */
export async function eventDrivesAdmit(context: ToolExecutionContext, event: EventInDrive): Promise<boolean> {
  if (event.driveId === null) return true;
  // SEC-2/3: an org drive's event is that org's content, whoever created or attends it.
  if (!(await checkActorDriveAuthentication(toolActor(context), event.driveId)).allowed) return false;
  // POL-8, and BYOK (ADR 0009 I6): the event's content is its HOME drive's, so that drive's org judges the model (and
  // refuses a run on the person's own key) even when the event is reached through a drive it was shared into.
  if (!(await driveReadableByModel(context, event.driveId))) return false;
  // A scoped key needs one of the event's drives, its home or one it is shared into.
  return (await filterDriveIdsByAppTokenScope(context, await getAllDriveIdsForEvent(event.id))).length > 0;
}

/** Whether the caller may change an event of this drive: an event is its home drive's, wherever else it is shared. */
export const agentMayChangeEvent = async (context: ToolExecutionContext, event: { driveId: string | null }): Promise<boolean> =>
  event.driveId === null ? !(await missesPersonalEvents(context)) : agentIsInDrive(context, event.driveId);

/**
 * The events that are in a drive of the agent's, whether that is their home or one they are shared into, and the one
 * whose trigger started the run. Those in no drive are left out for a run that `missesPersonalEvents`: a caller that
 * has asked already passes the answer.
 */
export async function eventsOpenToAgent<T extends EventInDrive>(context: ToolExecutionContext, found: T[], personalMissed?: boolean): Promise<T[]> {
  const inDrives = found.filter((event) => event.driveId !== null);
  const withoutPersonal = inDrives.length < found.length && (personalMissed ?? (await missesPersonalEvents(context)));
  const events = withoutPersonal ? inDrives : found;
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
