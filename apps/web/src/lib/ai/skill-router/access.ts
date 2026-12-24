/**
 * Whether the skill router runs for this turn. Off for everyone until an admin
 * turns the `skill_router` flag on for a named person (Admin → Feature Flags).
 *
 * The call sends the person's message to a provider the turn would not
 * otherwise use. So even for that person there is no call on-prem (the flag is
 * off there), on a turn that runs on their own model key (ADR 0009), or when
 * any org whose content the turn may carry restricts models or providers.
 */

import { isFeatureEnabled } from '@pagespace/lib/feature-flags/feature-flag-repository';
import { getOrgPolicies, listOrgIdsOfDrives } from '@pagespace/lib/organizations/policy-reader';
import { getMemberDriveIds } from '@pagespace/lib/permissions/member-drives';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { isDeciderConfigured } from './decider';

export type RouterAccess =
  | { readonly on: true }
  /** `flagged` = the person has the switch on, so the reason is worth logging. */
  | { readonly on: false; readonly flagged: boolean; readonly reason: string };

export interface RouterAccessInput {
  readonly actor: AccessActor;
  readonly ownModelKey: boolean;
  /** Drives whose content this turn carries, beyond the person's own memberships. */
  readonly contentDriveIds: readonly (string | null | undefined)[];
}

const blocked = (reason: string): RouterAccess => ({ on: false, flagged: true, reason });

/** Never rejects: any failure leaves the turn on today's prompt. */
export async function decideRouterAccess({ actor, ownModelKey, contentDriveIds }: RouterAccessInput): Promise<RouterAccess> {
  let flagged = false;
  try {
    flagged = await isFeatureEnabled('skill_router', actor.userId);
    if (!flagged) return { on: false, flagged, reason: 'flag-off' };
    if (!isDeciderConfigured()) return blocked('not-configured');
    if (ownModelKey) return blocked('own-model-key');

    // A conversation can hold content from any org the person is in, so all of
    // them count, not only the drive in view.
    const memberDrives = await getMemberDriveIds(actor, { includeTrashed: true });
    const turnDrives = contentDriveIds.filter((id): id is string => Boolean(id));
    const orgIds = await listOrgIdsOfDrives([...memberDrives, ...turnDrives]);
    const policies = await Promise.all(orgIds.map((orgId) => getOrgPolicies(orgId)));
    const restricted = policies.some((org) => org.providerAllowlist !== null || org.modelAllowlist !== null);
    return restricted ? blocked('org-model-policy') : { on: true };
  } catch {
    return { on: false, flagged, reason: 'access-check-failed' };
  }
}
