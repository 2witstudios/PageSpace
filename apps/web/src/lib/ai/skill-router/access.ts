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

import { isFeatureEnabled } from '@pagespace/lib/feature-flags/feature-flag-repository';
import { listReachableOrgIds } from '@pagespace/lib/permissions/reachable-orgs';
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
 * in view, so this reads who they are rather than what this session may open
 * (listReachableOrgIds).
 */
export async function hasModelRestrictingOrg({
  userId,
  agentPageId,
  contentDriveIds,
}: Omit<RouterAccessInput, 'ownModelKey'>): Promise<boolean> {
  const turnDrives = contentDriveIds.filter((id): id is string => Boolean(id));
  const orgIds = await listReachableOrgIds({ userId, agentPageId, driveIds: turnDrives });
  const policies = await Promise.all(orgIds.map((id) => getOrgPolicies(id)));
  return policies.some(({ providerAllowlist, modelAllowlist }) => providerAllowlist !== null || modelAllowlist !== null);
}

/** Why a person with the switch on is not routed this turn, or null when they are. */
export async function routerBlockedReason({ ownModelKey, ...reach }: RouterAccessInput): Promise<string | null> {
  if (!isDeciderConfigured()) return 'not-configured';
  if (ownModelKey) return 'own-model-key';
  return (await hasModelRestrictingOrg(reach)) ? 'org-model-policy' : null;
}
