/**
 * Whether the skill router may read this turn's message.
 *
 * Off for everyone until an admin turns the `skill_router` flag on for a named
 * person (Admin → Feature Flags). On-prem the flag is always off.
 *
 * The call sends the person's message to a provider the turn would not
 * otherwise use. So even for that person there is no call on a turn that runs
 * on their own model key (ADR 0009), or when any org whose content the turn
 * may carry restricts models or providers.
 */

import { db } from '@pagespace/db/db';
import { eq, inArray, isNotNull, and, or } from '@pagespace/db/operators';
import { calendarEventDrives, calendarEvents, eventAttendees } from '@pagespace/db/schema/calendar';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveAgentMembers, driveMembers, pagePermissions } from '@pagespace/db/schema/members';
import { orgMembers } from '@pagespace/db/schema/organizations';
import { isFeatureEnabled } from '@pagespace/lib/feature-flags/feature-flag-repository';
import { getOrgPolicies } from '@pagespace/lib/organizations/policy-reader';
import { isDeciderConfigured } from './decider';

/** Whether the person has the switch on. A failed read means off. */
export async function isRouterOn(userId: string): Promise<boolean> {
  try {
    return await isFeatureEnabled('skill_router', userId);
  } catch {
    return false;
  }
}

export interface RouterAccessInput {
  readonly userId: string;
  readonly ownModelKey: boolean;
  /** The page agent answering, which can read the drives it was added to. */
  readonly agentPageId?: string;
  /** Drives whose content this turn is known to carry. */
  readonly contentDriveIds: readonly (string | null | undefined)[];
}

/**
 * Whether any org the person or their agent can reach content of restricts
 * models or providers. A conversation can quote any of them, whatever drive is
 * in view, so this reads who they are rather than what this session may open:
 * org and drive membership, drives they own, pages shared with them, the
 * agent's drives, the turn's own, and the home drives of calendar events they
 * attend or see through one of those drives.
 */
export async function hasModelRestrictingOrg({
  userId,
  agentPageId,
  contentDriveIds,
}: Omit<RouterAccessInput, 'ownModelKey'>): Promise<boolean> {
  const turnDrives = contentDriveIds.filter((id): id is string => Boolean(id));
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
    or(inArray(column, owned), inArray(column, joined), inArray(column, agents), inArray(column, turnDrives));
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
  const orgIds = new Set([...memberOrgs, ...driveOrgs].flatMap(({ id }) => id ?? []));
  const policies = await Promise.all([...orgIds].map((id) => getOrgPolicies(id)));
  return policies.some(({ providerAllowlist, modelAllowlist }) => providerAllowlist !== null || modelAllowlist !== null);
}

/** Why a person with the switch on is not routed this turn, or null when they are. */
export async function routerBlockedReason({ ownModelKey, ...reach }: RouterAccessInput): Promise<string | null> {
  if (!isDeciderConfigured()) return 'not-configured';
  if (ownModelKey) return 'own-model-key';
  return (await hasModelRestrictingOrg(reach)) ? 'org-model-policy' : null;
}
