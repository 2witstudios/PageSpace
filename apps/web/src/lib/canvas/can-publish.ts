import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { getOrgPolicies } from '@pagespace/lib/organizations/policy-reader';
import { publishingDecision } from '@pagespace/lib/organizations/sharing-decisions';
import { isHomeDrive } from '@pagespace/lib/services/drive-guards';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { isPublishConfigured } from './published-storage';

type PublishableDrive = { readonly kind: 'STANDARD' | 'HOME'; readonly orgId?: string | null };

/** Whether the org's policy lets its drives publish. Unknown counts as yes: this only decides what is offered. */
const orgMayPublish = async (orgId: string): Promise<boolean> => {
  try {
    return publishingDecision(await getOrgPolicies(orgId)).ok;
  } catch (error) {
    loggers.api.warn('Could not read the publishing policy for the drive list', { orgId, error: String(error) });
    return true;
  }
};

/**
 * Each drive with whether it can have a published site at all: not a Home drive, not on a server
 * without publishing, not in an org whose policy turns it off. Only for what the app offers; the
 * publish routes decide for themselves. An org that has not paid is not counted: that passes.
 */
export async function withCanPublish<D extends PublishableDrive>(drives: readonly D[]): Promise<(D & { canPublish: boolean })[]> {
  const isOn = isPublishConfigured() && process.env.CANVAS_PUBLISHING_DISABLED !== 'true';
  const orgIds = isOn ? [...new Set(drives.flatMap(({ orgId }) => (orgId ? [orgId] : [])))] : [];
  const refused = new Set((await Promise.all(orgIds.map(async (id) => ((await orgMayPublish(id)) ? [] : [id])))).flat());
  return drives.map((drive) => ({
    ...drive,
    canPublish: isOn && !isHomeDrive(drive) && !(drive.orgId && refused.has(drive.orgId)),
  }));
}

/** Someone whose action can put a page on the web, with their own access to pages, a key's limits included. */
export interface Publisher {
  readonly actor: AccessActor;
  readonly canEdit: (pageId: string) => Promise<boolean>;
}

/** Whether this person may publish the page: its drive can have a site, and they can edit the page. */
export async function mayPublishPage({ pageId, driveId }: { pageId: string; driveId: string }, { canEdit }: Publisher): Promise<boolean> {
  const [drive] = await withCanPublish(
    await db.select({ kind: drives.kind, orgId: drives.orgId }).from(drives).where(eq(drives.id, driveId)),
  );
  return Boolean(drive?.canPublish) && canEdit(pageId);
}
