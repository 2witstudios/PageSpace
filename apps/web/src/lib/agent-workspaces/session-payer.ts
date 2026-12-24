/**
 * Who pays for a session's compute, and on what plan: the drive's owner (or its organization's plan), or the session's
 * own owner when it has no drive. Never the person acting. One copy, so running a command and reading a diff in the
 * same session are held to the same plan.
 */

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { toPersonalSubscriptionTier, type SubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import { computeTierForDrive } from '@pagespace/lib/billing/sandbox-eligibility';
import { isOrgLapsedForDrive } from '@pagespace/lib/organizations/status';
import type { AgentSessionRecord } from '@pagespace/lib/services/agent-workspaces/agent-workspaces-store';

/** Null when the session names a drive that no longer exists: nobody pays for it. */
export async function resolveSessionPayer(
  session: Pick<AgentSessionRecord, 'driveId' | 'ownerId'>,
): Promise<{ payerId: string; tier: SubscriptionTier } | null> {
  const drive = session.driveId
    ? await db.query.drives.findFirst({ where: eq(drives.id, session.driveId), columns: { ownerId: true, orgId: true } })
    : undefined;
  if (session.driveId && !drive) return null;

  const payerId = drive?.ownerId ?? session.ownerId;
  const payer = await db.query.users.findFirst({ where: eq(users.id, payerId), columns: { subscriptionTier: true } });
  // WAL-9: an org drive's compute runs on the org's tier, not the lead's own plan.
  return { payerId, tier: computeTierForDrive(drive, toPersonalSubscriptionTier(payer?.subscriptionTier), await isOrgLapsedForDrive(drive)) };
}
