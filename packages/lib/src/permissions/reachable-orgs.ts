import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNotNull, or } from '@pagespace/db/operators';
import { calendarEventDrives, calendarEvents, eventAttendees } from '@pagespace/db/schema/calendar';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveAgentMembers, driveMembers, pagePermissions } from '@pagespace/db/schema/members';
import { orgMembers } from '@pagespace/db/schema/organizations';

/**
 * Every org whose content a person, or the page agent answering them, may hold:
 * their orgs, and the orgs of drives they own, joined or were shared a page
 * from, of the agent's drives, of `driveIds`, and of the home drives of
 * calendar events they made, attend, or see through one of those drives.
 *
 * Decides no access. It is deliberately wide (pending rows, expired shares and
 * trashed drives count), for a caller that must rule out every org before
 * sending the person's text somewhere an org's policy could forbid.
 */
export async function listReachableOrgIds({
  userId,
  agentPageId,
  driveIds,
}: {
  readonly userId: string;
  readonly agentPageId?: string;
  readonly driveIds: readonly string[];
}): Promise<string[]> {
  const owned = db.select({ id: drives.id }).from(drives).where(eq(drives.ownerId, userId));
  const joined = db.select({ id: driveMembers.driveId }).from(driveMembers).where(eq(driveMembers.userId, userId));
  const agents = db
    .select({ id: driveAgentMembers.driveId })
    .from(driveAgentMembers)
    .where(eq(driveAgentMembers.agentPageId, agentPageId ?? ''));
  const sharedPages = db
    .select({ id: pages.driveId })
    .from(pagePermissions)
    .innerJoin(pages, eq(pages.id, pagePermissions.pageId))
    .where(eq(pagePermissions.userId, userId));
  const attendedEvents = db
    .select({ id: calendarEvents.driveId })
    .from(eventAttendees)
    .innerJoin(calendarEvents, eq(calendarEvents.id, eventAttendees.eventId))
    .where(eq(eventAttendees.userId, userId));
  const createdEvents = db
    .select({ id: calendarEvents.driveId })
    .from(calendarEvents)
    .where(eq(calendarEvents.createdById, userId));
  const isOpenDrive = (column: typeof drives.id | typeof calendarEventDrives.driveId) =>
    or(inArray(column, owned), inArray(column, joined), inArray(column, agents), inArray(column, [...driveIds]));
  const sharedEvents = db
    .select({ id: calendarEvents.driveId })
    .from(calendarEventDrives)
    .innerJoin(calendarEvents, eq(calendarEvents.id, calendarEventDrives.eventId))
    .where(isOpenDrive(calendarEventDrives.driveId));

  const [memberOrgs, driveOrgs] = await Promise.all([
    db.select({ id: orgMembers.orgId }).from(orgMembers).where(eq(orgMembers.userId, userId)),
    db
      .selectDistinct({ id: drives.orgId })
      .from(drives)
      .where(
        and(
          isNotNull(drives.orgId),
          or(
            isOpenDrive(drives.id),
            inArray(drives.id, sharedPages),
            inArray(drives.id, attendedEvents),
            inArray(drives.id, createdEvents),
            inArray(drives.id, sharedEvents),
          ),
        ),
      ),
  ]);
  return [...new Set([...memberOrgs, ...driveOrgs].flatMap(({ id }) => id ?? []))];
}
