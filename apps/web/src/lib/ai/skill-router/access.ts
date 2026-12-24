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
import { drives, pages } from '@pagespace/db/schema/core';
import { driveMembers, pagePermissions } from '@pagespace/db/schema/members';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { isFeatureEnabled } from '@pagespace/lib/feature-flags/feature-flag-repository';
import { parseOrgPolicies } from '@pagespace/lib/organizations/policies-core';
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
  /** Drives whose content this turn is known to carry. */
  readonly contentDriveIds: readonly (string | null | undefined)[];
}

/**
 * Whether any org the person can reach content of restricts models or
 * providers. A conversation can quote any of them, whatever drive is in view,
 * so this reads who they are rather than what this session may open: org and
 * drive membership, drives they own, pages shared with them, and the turn's
 * own drives.
 */
export async function hasModelRestrictingOrg(userId: string, contentDriveIds: readonly string[]): Promise<boolean> {
  const memberOrgs = db.select({ id: orgMembers.orgId }).from(orgMembers).where(eq(orgMembers.userId, userId));
  const joinedDrives = db.select({ id: driveMembers.driveId }).from(driveMembers).where(eq(driveMembers.userId, userId));
  const sharedDrives = db
    .select({ id: pages.driveId })
    .from(pagePermissions)
    .innerJoin(pages, eq(pages.id, pagePermissions.pageId))
    .where(eq(pagePermissions.userId, userId));
  const driveOrgs = db
    .select({ id: drives.orgId })
    .from(drives)
    .where(
      and(
        isNotNull(drives.orgId),
        or(
          eq(drives.ownerId, userId),
          inArray(drives.id, joinedDrives),
          inArray(drives.id, sharedDrives),
          contentDriveIds.length > 0 ? inArray(drives.id, [...contentDriveIds]) : undefined,
        ),
      ),
    );
  const orgs = await db
    .select({ policies: organizations.policies })
    .from(organizations)
    .where(or(inArray(organizations.id, memberOrgs), inArray(organizations.id, driveOrgs)));
  return orgs.some(({ policies }) => {
    const { providerAllowlist, modelAllowlist } = parseOrgPolicies(policies);
    return providerAllowlist !== null || modelAllowlist !== null;
  });
}

/** Why a person with the switch on is not routed this turn, or null when they are. */
export async function routerBlockedReason({ userId, ownModelKey, contentDriveIds }: RouterAccessInput): Promise<string | null> {
  if (!isDeciderConfigured()) return 'not-configured';
  if (ownModelKey) return 'own-model-key';
  const turnDrives = contentDriveIds.filter((id): id is string => Boolean(id));
  return (await hasModelRestrictingOrg(userId, turnDrives)) ? 'org-model-policy' : null;
}
