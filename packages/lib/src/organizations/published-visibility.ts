/**
 * Published-site visibility — the IO half (Spec POL-4). See published-visibility-core.ts for why a paused site is
 * moved, not marked, and why visibility is a function of the LIVE policy.
 *
 * Three things use this:
 *  - assertPrefixWritable: every write into `published/<prefix>/` asks first, so a hidden site can never be
 *    re-exposed by a republish, a site-file regeneration or a mirror (the write that would undo the pause).
 *  - reconcileOrgPublishedVisibility: after a policy change, park what is now hidden and restore what is visible.
 *  - reconcileAllPublishedVisibility: the sweep that retries anything a failed object-store call left behind.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { contentSiteHolds, type ContentSiteHoldSource } from '@pagespace/db/schema/content-safety';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { dataSubjectRequests } from '@pagespace/db/schema/data-subject-requests';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { loggers } from '../logging/logger-config';
import { listLedDrivesWithSharing } from '../permissions/led-drives-sharing';
import { erasureUnderWay } from './owner-candidate';
import { getOrgPolicies, listOrgsSettingPolicyKeys } from './policy-reader';
import {
  PARKED_PREFIX,
  PUBLISHED_PREFIX,
  movePrefix,
  prefixVisible,
  type PrefixKind,
  type PublishedObjectStore,
} from './published-visibility-core';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

export class PublishHiddenError extends Error {
  readonly code = 'org_policy' as const;
  readonly statusCode = 403 as const;
  constructor(
    readonly prefix: string,
    message = "This organization's policies pause publishing to the web, so this site cannot be written to.",
  ) {
    super(message);
    this.name = 'PublishHiddenError';
  }
}

/**
 * A write refused because the drive's sites are held by a content-safety takedown, a user suspension or the drive
 * being in the trash. Same
 * class as the policy refusal, so every caller that already answers 403 for a hidden site does so here too; the
 * wording gives no reason.
 */
export class PublishHeldError extends PublishHiddenError {
  constructor(prefix: string) {
    super(prefix, 'Publishing is not available for this site.');
    this.name = 'PublishHeldError';
  }
}

export const PUBLISH_CLOSING = "This drive's owner is deleting their account, so nothing can be published here.";

/** A write refused because the account that leads the drive is being deleted, and the drive with it. */
export class PublishClosingError extends PublishHiddenError {
  constructor(prefix: string) {
    super(prefix, PUBLISH_CLOSING);
    this.name = 'PublishClosingError';
  }
}

/**
 * Whether the drive goes away with its lead's account: a personal drive whose lead has an erasure under way. An org
 * drive stays (it passes to the org Owner), and a blocked request deletes nothing until an admin decides.
 */
export async function isDriveClosing(driveId: string, executor: Executor = db): Promise<boolean> {
  const [request] = await executor
    .select({ id: dataSubjectRequests.id })
    .from(dataSubjectRequests)
    .innerJoin(drives, eq(drives.ownerId, dataSubjectRequests.userId))
    .where(and(eq(drives.id, driveId), isNull(drives.orgId), erasureUnderWay()))
    .limit(1);
  return request !== undefined;
}

/** The subset of `driveIds` whose published sites are held (content_site_holds). */
async function heldDriveIds(driveIds: readonly string[], executor: Executor = db): Promise<Set<string>> {
  const held = new Set<string>();
  for (let i = 0; i < driveIds.length; i += 500) {
    const rows = await executor
      .select({ driveId: contentSiteHolds.driveId })
      .from(contentSiteHolds)
      .where(inArray(contentSiteHolds.driveId, driveIds.slice(i, i + 500)));
    for (const row of rows) held.add(row.driveId);
  }
  return held;
}

export async function isDriveSiteHeld(driveId: string, executor: Executor = db): Promise<boolean> {
  return (await heldDriveIds([driveId], executor)).has(driveId);
}

export interface PrefixOwner {
  orgId: string | null;
  kind: PrefixKind;
  driveId: string;
}

/** Who a `published/<prefix>/` belongs to: a drive's own subdomain, or a custom domain host. Null when nobody's. */
export async function resolvePrefixOwner(prefix: string, executor: Executor = db): Promise<PrefixOwner | null> {
  const [site] = await executor.select({ id: drives.id, orgId: drives.orgId }).from(drives).where(eq(drives.publishSubdomain, prefix)).limit(1);
  if (site) return { orgId: site.orgId, kind: 'site', driveId: site.id };
  const [domain] = await executor
    .select({ driveId: customDomains.driveId, platformOwned: customDomains.platformOwned, orgId: drives.orgId })
    .from(customDomains)
    .innerJoin(drives, eq(drives.id, customDomains.driveId))
    .where(eq(customDomains.hostname, prefix))
    .limit(1);
  if (domain) return { orgId: domain.orgId, kind: domain.platformOwned ? 'platform_domain' : 'domain', driveId: domain.driveId };
  return null;
}

/**
 * Why an owner's prefix is or is not public: `held` by a content-safety hold on the drive (checked first, it
 * overrides everything), hidden by the org's live `policy`, or `visible`. The one statement of the rule.
 */
async function ownerVisibility(owner: PrefixOwner, executor: Executor): Promise<'visible' | 'held' | 'policy'> {
  if (await isDriveSiteHeld(owner.driveId, executor)) return 'held';
  if (owner.orgId && !prefixVisible(await getOrgPolicies(owner.orgId, executor), owner.kind)) return 'policy';
  return 'visible';
}

const ownerVisible = async (owner: PrefixOwner, executor: Executor) => (await ownerVisibility(owner, executor)) === 'visible';

/**
 * Whether the prefix is publicly readable right now: its drive is not held, and the live policy of its owner's
 * org allows it. Unowned = visible.
 */
export async function isPrefixVisible(prefix: string, executor: Executor = db): Promise<boolean> {
  const owner = await resolvePrefixOwner(prefix, executor);
  return owner ? ownerVisible(owner, executor) : true;
}

/** Refuse a write into a hidden site. Called before every PUT or COPY into `published/<prefix>/`. */
export async function assertPrefixWritable(prefix: string, executor: Executor = db): Promise<void> {
  const owner = await resolvePrefixOwner(prefix, executor);
  if (!owner) return;
  const visibility = await ownerVisibility(owner, executor);
  if (visibility === 'held') throw new PublishHeldError(prefix);
  if (visibility === 'policy') throw new PublishHiddenError(prefix);
  if (await isDriveClosing(owner.driveId, executor)) throw new PublishClosingError(prefix);
}

export interface PrefixOutcome {
  prefix: string;
  action: 'parked' | 'restored' | 'unchanged' | 'failed';
  objects: number;
  error?: string;
}

async function reconcilePrefix(store: PublishedObjectStore, prefix: string, visible: boolean): Promise<PrefixOutcome> {
  try {
    if (visible) {
      const res = await movePrefix(store, `${PARKED_PREFIX}${prefix}/`, `${PUBLISHED_PREFIX}${prefix}/`, { overwrite: false });
      const objects = res.moved + res.kept;
      return { prefix, action: objects > 0 ? 'restored' : 'unchanged', objects };
    }
    const res = await movePrefix(store, `${PUBLISHED_PREFIX}${prefix}/`, `${PARKED_PREFIX}${prefix}/`);
    return { prefix, action: res.moved > 0 ? 'parked' : 'unchanged', objects: res.moved };
  } catch (error) {
    loggers.api.error('Published visibility reconcile failed for a prefix', error as Error, { prefix });
    return { prefix, action: 'failed', objects: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The prefixes an org's drives publish under, with their kind: each drive's subdomain and each custom domain host. */
interface DrivePrefix {
  prefix: string;
  kind: PrefixKind;
  driveId: string;
}

/** The prefixes these drives publish under, with their kind: each drive's subdomain and each custom domain host. */
async function prefixesOfDrives(driveRows: ReadonlyArray<{ id: string; sub: string | null }>, executor: Executor): Promise<DrivePrefix[]> {
  const out: DrivePrefix[] = [];
  for (const d of driveRows) if (d.sub) out.push({ prefix: d.sub, kind: 'site', driveId: d.id });
  const driveIds = driveRows.map((d) => d.id);
  for (let i = 0; i < driveIds.length; i += 500) {
    const domains = await executor
      .select({ host: customDomains.hostname, platformOwned: customDomains.platformOwned, driveId: customDomains.driveId })
      .from(customDomains)
      .where(inArray(customDomains.driveId, driveIds.slice(i, i + 500)));
    for (const d of domains) out.push({ prefix: d.host, kind: d.platformOwned ? 'platform_domain' : 'domain', driveId: d.driveId });
  }
  return out;
}

async function orgPrefixes(orgId: string, executor: Executor): Promise<DrivePrefix[]> {
  const orgDrives = await executor.select({ id: drives.id, sub: drives.publishSubdomain }).from(drives).where(eq(drives.orgId, orgId));
  return prefixesOfDrives(orgDrives, executor);
}

/** Make the bucket match the org's live policies: park every hidden prefix, restore every visible one. */
export async function reconcileOrgPublishedVisibility(orgId: string, store: PublishedObjectStore, executor: Executor = db): Promise<PrefixOutcome[]> {
  const policies = await getOrgPolicies(orgId, executor);
  const prefixes = await orgPrefixes(orgId, executor);
  // A drive held by a takedown or suspension stays parked whatever the policy says.
  const held = await heldDriveIds([...new Set(prefixes.map((p) => p.driveId))], executor);
  const outcomes: PrefixOutcome[] = [];
  for (const { prefix, kind, driveId } of prefixes) {
    outcomes.push(await reconcilePrefix(store, prefix, !held.has(driveId) && prefixVisible(policies, kind)));
  }
  return outcomes;
}

/** Orgs whose stored policies restrict publishing or domains (a key is set; the live parse decides). */
export async function listOrgsRestrictingPublishing(executor: Executor = db): Promise<string[]> {
  const orgs = await listOrgsSettingPolicyKeys(['publishWeb', 'customDomains'], executor);
  return orgs.filter((o) => !o.policies.publishWeb || !o.policies.customDomains).map((o) => o.orgId);
}

/**
 * The retry sweep. (1) Every prefix sitting in `suspended/` is checked against its owner's LIVE policy and restored
 * only if it should be visible again, which is what finishes a restore whose object-store call failed after the
 * policy changed; a prefix that should stay hidden is left alone (never restored and re-parked). (2) Every org that
 * restricts publishing is reconciled, re-parking anything that reappeared in a hidden site's public prefix.
 * (3) Every drive under a content-safety hold is re-parked the same way. Before all three, (0) trash holds are
 * made to follow `drives.isTrashed` (reconcileDriveTrashHolds).
 */
export async function reconcileAllPublishedVisibility(store: PublishedObjectStore, executor: Executor = db): Promise<PrefixOutcome[]> {
  // (0) Trash holds follow `drives.isTrashed` first, so the passes below see every trashed drive as held.
  const outcomes: PrefixOutcome[] = await reconcileDriveTrashHolds(store, executor);
  const seen = new Set<string>(outcomes.map((o) => o.prefix));
  for (const prefix of await store.listPrefixes(PARKED_PREFIX)) {
    const owner = await resolvePrefixOwner(prefix, executor);
    if (!owner) continue;
    if (!(await ownerVisible(owner, executor))) continue;
    outcomes.push(await reconcilePrefix(store, prefix, true));
    seen.add(prefix);
  }
  for (const orgId of await listOrgsRestrictingPublishing(executor)) {
    for (const o of await reconcileOrgPublishedVisibility(orgId, store, executor)) {
      if (!seen.has(o.prefix)) {
        outcomes.push(o);
        seen.add(o.prefix);
      }
    }
  }
  // (3) Every drive held by a takedown or a suspension is re-parked. A publish that passed the write guard just
  // before its hold was written can land an object after the move; this puts it back within one tick.
  const held = await executor.selectDistinct({ id: contentSiteHolds.driveId, sub: drives.publishSubdomain }).from(contentSiteHolds).innerJoin(drives, eq(drives.id, contentSiteHolds.driveId));
  for (const { prefix } of await prefixesOfDrives(held, executor)) {
    if (seen.has(prefix)) continue;
    outcomes.push(await reconcilePrefix(store, prefix, false));
  }
  return outcomes;
}

// ---------------------------------------------------------------------------
// Site holds: parking a drive's sites for a takedown, a suspension or the drive's trashing
// ---------------------------------------------------------------------------

export interface DriveSitesOutcome {
  driveId: string;
  prefixes: PrefixOutcome[];
}

/**
 * Who owns a hold: a takedown case, a suspended user, or the drive's own trashing (`driveTrash`, lifted by
 * restoring the drive). One hold per holder per drive.
 */
export type SiteHoldHolder = { caseId: string } | { userId: string } | { driveTrash: true };

export const DRIVE_TRASH_HOLDER = 'drive_trash';

const holderKey = (holder: SiteHoldHolder): string => {
  if ('caseId' in holder) return `case:${holder.caseId}`;
  if ('userId' in holder) return `user:${holder.userId}`;
  return DRIVE_TRASH_HOLDER;
};

const holderSource = (holder: SiteHoldHolder): ContentSiteHoldSource => {
  if ('caseId' in holder) return 'takedown';
  if ('userId' in holder) return 'user_suspension';
  return 'drive_trash';
};

/** Serialises every change to one drive's holds: a hold being placed, and a hold being counted and lifted. */
async function lockDriveHolds(tx: Tx, driveId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`content_site_holds:${driveId}`}, 0))`);
}

const failedPrefixes = (outcome: DriveSitesOutcome) => outcome.prefixes.filter((p) => p.action === 'failed');

/** Move every prefix of a drive to where `visible` says it belongs. Never throws: a prefix that failed is in the outcome. */
async function collectDriveSiteMoves(driveId: string, verb: 'park' | 'restore', store: PublishedObjectStore, executor: Executor): Promise<DriveSitesOutcome> {
  const [drive] = await executor.select({ id: drives.id, sub: drives.publishSubdomain, orgId: drives.orgId }).from(drives).where(eq(drives.id, driveId)).limit(1);
  const outcome: DriveSitesOutcome = { driveId, prefixes: [] };
  if (drive) {
    const policies = verb === 'restore' && drive.orgId ? await getOrgPolicies(drive.orgId, executor) : null;
    for (const { prefix, kind } of await prefixesOfDrives([drive], executor)) {
      outcome.prefixes.push(await reconcilePrefix(store, prefix, verb === 'restore' && prefixVisible(policies, kind)));
    }
  }
  return outcome;
}

/** Move every prefix of a drive to where `visible` says it belongs. Throws if any prefix could not be moved. */
async function moveDriveSites(driveId: string, verb: 'park' | 'restore', store: PublishedObjectStore, executor: Executor): Promise<DriveSitesOutcome> {
  const outcome = await collectDriveSiteMoves(driveId, verb, store, executor);
  const failed = failedPrefixes(outcome);
  if (failed.length > 0) throw new Error(`Could not ${verb} ${failed.map((p) => p.prefix).join(', ')}: ${failed[0].error ?? 'unknown error'}`);
  return outcome;
}

/**
 * Take every published site of a drive off the public bucket and keep it off, on behalf of one holder.
 *
 * The hold row is written FIRST: from that moment every publish write into the drive's prefixes is refused and
 * the reconcile sweep will not restore them, so a failure part-way through the move leaves a site that can only
 * get more hidden, never less. Rerunning finishes the move. Throws when a prefix could not be moved, so the
 * caller's step is recorded as failed and retried; the hold stays.
 *
 * Holding a drive that someone else already holds adds a second, independent hold.
 */
export async function parkDriveSites(
  input: { driveId: string; holder: SiteHoldHolder; createdBy?: string | null },
  store: PublishedObjectStore,
  executor: Executor = db,
): Promise<DriveSitesOutcome> {
  // Under the drive's hold lock, so a release that is counting the holds either
  // sees this one or has finished (and restored) before it is written.
  await executor.transaction(async (tx) => {
    await lockDriveHolds(tx, input.driveId);
    await insertHold(tx, input);
  });
  return moveDriveSites(input.driveId, 'park', store, executor);
}

async function insertHold(tx: Tx, input: { driveId: string; holder: SiteHoldHolder; createdBy?: string | null }): Promise<void> {
  const { holder } = input;
  const insert = tx.insert(contentSiteHolds).values({
    driveId: input.driveId,
    holder: holderKey(holder),
    source: holderSource(holder),
    caseId: 'caseId' in holder ? holder.caseId : null,
    userId: 'userId' in holder ? holder.userId : null,
    createdBy: input.createdBy ?? null,
  });
  const target = [contentSiteHolds.driveId, contentSiteHolds.holder];
  if ('driveTrash' in holder) {
    // A trash hold placed again (a restore whose release failed left the old one behind) restarts its grace
    // window: the sweep measures TRASH_HOLD_GRACE_MS from `createdAt`, and an old timestamp would let it lift the
    // hold in the moment between this trash placing it and flagging the drive.
    await insert.onConflictDoUpdate({ target, set: { createdAt: sql`now()`, createdBy: input.createdBy ?? null } });
    return;
  }
  await insert.onConflictDoNothing({ target });
}

export interface ReleaseHoldOutcome extends DriveSitesOutcome {
  /** False when this holder had no hold on the drive: nothing was changed. */
  released: boolean;
  /** Holds other holders still have on the drive. While any remain, the sites stay parked. */
  remainingHolds: number;
}

/**
 * Lift ONE holder's hold on a drive. The sites come back only when it was the last hold; while a takedown case
 * or a suspension still holds the drive, they stay parked. When it is the last, the objects move back BEFORE the
 * row is deleted, so a failure leaves the drive held (and hidden) rather than half-restored and unprotected.
 */
export async function releaseDriveHold(
  input: { driveId: string; holder: SiteHoldHolder },
  store: PublishedObjectStore,
  executor: Executor = db,
): Promise<ReleaseHoldOutcome> {
  const key = holderKey(input.holder);
  // Count and delete in ONE transaction, under the drive's hold lock. Apart, two
  // holders lifting the last two holds at once would each count two, each leave
  // "one remaining", and the drive would end with no hold and its sites parked.
  return executor.transaction(async (tx) => {
    await lockDriveHolds(tx, input.driveId);
    const holds = await tx.select({ holder: contentSiteHolds.holder }).from(contentSiteHolds).where(eq(contentSiteHolds.driveId, input.driveId));
    if (!holds.some((hold) => hold.holder === key)) {
      return { driveId: input.driveId, prefixes: [], released: false, remainingHolds: holds.length };
    }
    const remainingHolds = holds.length - 1;
    // A failed restore throws and rolls the delete back: the drive stays held.
    const outcome = remainingHolds === 0 ? await moveDriveSites(input.driveId, 'restore', store, tx) : { driveId: input.driveId, prefixes: [] };
    await tx.delete(contentSiteHolds).where(and(eq(contentSiteHolds.driveId, input.driveId), eq(contentSiteHolds.holder, key)));
    return { ...outcome, released: true, remainingHolds };
  });
}

export interface UserSitesOutcome {
  parked: DriveSitesOutcome[];
  /** Drives left alone, for an admin to decide through a scoped takedown. */
  skipped: Array<{ driveId: string; reason: 'org_drive_with_other_members' }>;
}

/**
 * Park the published sites of the drives a user OWNS (used when suspending them). An org drive that other people
 * are members of is not the user's alone to lose: it is reported in `skipped` and left published.
 * Only drives that publish something are considered.
 */
export async function parkUserSites(
  input: { userId: string; createdBy?: string | null },
  store: PublishedObjectStore,
  executor: Executor = db,
): Promise<UserSitesOutcome> {
  const owned = await listLedDrivesWithSharing(input.userId, executor);
  const publishing = new Set((await prefixesOfDrives(owned, executor)).map((p) => p.driveId));

  const result: UserSitesOutcome = { parked: [], skipped: [] };
  for (const drive of owned) {
    if (!publishing.has(drive.id)) continue;
    // An org drive with other real members is not this user's alone (see listLedDrivesWithSharing): a drive
    // with only pending invitations or GUEST rows is, and is parked.
    if (drive.sharedWithOthers) {
      result.skipped.push({ driveId: drive.id, reason: 'org_drive_with_other_members' });
      continue;
    }
    result.parked.push(await parkDriveSites({ driveId: drive.id, holder: { userId: input.userId }, createdBy: input.createdBy }, store, executor));
  }
  return result;
}

/** Thrown when a suspension's holds are asked to be lifted while the suspension is still in force. */
export class UserStillSuspendedError extends Error {
  constructor(readonly userId: string) {
    super('The user is still suspended; lift the suspension before restoring their sites.');
    this.name = 'UserStillSuspendedError';
  }
}

/**
 * Lift the holds a user's suspension placed. Refused while the user is still suspended. A drive that a takedown
 * case also holds stays parked: only the suspension's own hold is removed.
 */
export async function restoreUserSites(userId: string, store: PublishedObjectStore, executor: Executor = db): Promise<ReleaseHoldOutcome[]> {
  const [user] = await executor.select({ suspendedAt: users.suspendedAt }).from(users).where(eq(users.id, userId)).limit(1);
  if (user?.suspendedAt) throw new UserStillSuspendedError(userId);

  const holds = await executor
    .select({ driveId: contentSiteHolds.driveId })
    .from(contentSiteHolds)
    .where(eq(contentSiteHolds.holder, holderKey({ userId })));
  const outcomes: ReleaseHoldOutcome[] = [];
  for (const hold of holds) outcomes.push(await releaseDriveHold({ driveId: hold.driveId, holder: { userId } }, store, executor));
  return outcomes;
}

/**
 * Every prefix a drive publishes under: its subdomain and each of its custom domain hosts. Read while the drive's
 * rows still exist, so a permanent delete can clear both `published/` and `suspended/` for each one: a parked copy
 * left behind would otherwise be restored by the reconcile sweep onto whichever drive claims the name next.
 */
export async function listDrivePublishPrefixes(driveId: string, executor: Executor = db): Promise<string[]> {
  const [drive] = await executor.select({ id: drives.id, sub: drives.publishSubdomain }).from(drives).where(eq(drives.id, driveId)).limit(1);
  if (!drive) return [];
  return (await prefixesOfDrives([drive], executor)).map((p) => p.prefix);
}

/** A published file that goes with a drive but is not under one of the drive's own addresses. */
export interface OutlyingPublishedFile {
  pageId: string;
  artifactKey: string;
  /** The site it belongs to is another drive's (a page that moved in and is still published where it came from). */
  onOtherDriveSite: boolean;
}

/**
 * The published files that clearing a drive's prefixes (listDrivePublishPrefixes) would miss: pages of the drive
 * stored under an address it no longer has, and pages living in the drive but published on another drive's site.
 * Their records go with the drive all the same.
 */
export async function listOutlyingPublishedFiles(driveId: string, executor: Executor = db): Promise<OutlyingPublishedFile[]> {
  const own = (await listDrivePublishPrefixes(driveId, executor)).map((prefix) => `${PUBLISHED_PREFIX}${prefix}/`);
  const rows = await executor
    .select({ pageId: publishedPages.pageId, artifactKey: publishedPages.artifactKey, siteDriveId: publishedPages.driveId })
    .from(publishedPages)
    .innerJoin(pages, eq(pages.id, publishedPages.pageId))
    .where(or(eq(publishedPages.driveId, driveId), eq(pages.driveId, driveId)));

  const outlying: OutlyingPublishedFile[] = [];
  for (const row of rows) {
    const onOtherDriveSite = row.siteDriveId !== driveId;
    if (!onOtherDriveSite) {
      if (own.some((prefix) => row.artifactKey.startsWith(prefix))) continue;
      // An address the drive gave up may be another drive's by now, and so may the file there.
      const owner = await resolvePrefixOwner(row.artifactKey.split('/')[1] ?? '', executor);
      if (owner && owner.driveId !== driveId) continue;
    }
    outlying.push({ pageId: row.pageId, artifactKey: row.artifactKey, onOtherDriveSite });
  }
  return outlying;
}

/**
 * Drop a drive's trash hold because the drive is being deleted for good (the table has no foreign key to cascade
 * it). Only the trash hold: a takedown or suspension hold is part of that case's or suspension's record and is
 * left in place. It is inert once the drive is gone (drive ids are never reused, and the sweep inner-joins
 * `drives`), and keeping it lets the case still show it held the drive.
 */
export async function deleteDriveTrashHold(driveId: string, executor: Executor = db): Promise<void> {
  await executor
    .delete(contentSiteHolds)
    .where(and(eq(contentSiteHolds.driveId, driveId), eq(contentSiteHolds.holder, DRIVE_TRASH_HOLDER)));
}

/**
 * A trash hold younger than this is never lifted by the sweep, even on a drive that is not trashed: trashing places
 * the hold a moment BEFORE it flags the drive, and the sweep must not lift it in between.
 */
export const TRASH_HOLD_GRACE_MS = 15 * 60 * 1000;

/** A whole drive that failed in the trash pass. `drive:<id>` is not a host prefix: no hostname or subdomain has a colon. */
const failedDrive = (driveId: string, error: unknown): PrefixOutcome => ({
  prefix: `drive:${driveId}`,
  action: 'failed',
  objects: 0,
  error: error instanceof Error ? error.message : String(error),
});

/**
 * Make every `drive_trash` hold match `drives.isTrashed`, for the reconcile sweep. Trash and restore do this
 * eagerly; the sweep is the safety net, and the backfill for drives trashed before trash holds existed.
 *
 *  - A trashed drive that publishes something (a subdomain or a custom domain) and has no trash hold gets one,
 *    and its sites are parked.
 *  - A trash hold on a drive that is no longer trashed is lifted (the site comes back unless another hold
 *    remains), once it is older than TRASH_HOLD_GRACE_MS.
 *
 * Each decision is re-checked under the drive's hold lock, against `isTrashed` as committed at that moment, so a
 * trash or restore running alongside never has its hold undone by a stale read. Never throws: a drive that failed
 * comes back as a `failed` outcome and the next tick retries it.
 */
export async function reconcileDriveTrashHolds(store: PublishedObjectStore, executor: Executor = db, now: Date = new Date()): Promise<PrefixOutcome[]> {
  const outcomes: PrefixOutcome[] = [];

  const trashHold = and(eq(contentSiteHolds.driveId, drives.id), eq(contentSiteHolds.holder, DRIVE_TRASH_HOLDER));
  const unheld = await executor
    .select({ id: drives.id })
    .from(drives)
    .leftJoin(contentSiteHolds, trashHold)
    .where(
      and(
        eq(drives.isTrashed, true),
        isNull(contentSiteHolds.id),
        or(
          isNotNull(drives.publishSubdomain),
          sql`exists (select 1 from ${customDomains} where ${customDomains.driveId} = ${drives.id})`,
        ),
      ),
    );
  for (const { id } of unheld) {
    try {
      const placed = await executor.transaction(async (tx) => {
        await lockDriveHolds(tx, id);
        const [drive] = await tx.select({ isTrashed: drives.isTrashed }).from(drives).where(eq(drives.id, id)).limit(1);
        if (!drive?.isTrashed) return false;
        await insertHold(tx, { driveId: id, holder: { driveTrash: true } });
        return true;
      });
      if (placed) outcomes.push(...(await collectDriveSiteMoves(id, 'park', store, executor)).prefixes);
    } catch (error) {
      loggers.api.error('Trash hold reconcile: could not hold a trashed drive', error as Error, { driveId: id });
      outcomes.push(failedDrive(id, error));
    }
  }

  const stale = await executor
    .select({ id: drives.id })
    .from(contentSiteHolds)
    .innerJoin(drives, eq(drives.id, contentSiteHolds.driveId))
    .where(
      and(
        eq(contentSiteHolds.holder, DRIVE_TRASH_HOLDER),
        ne(drives.isTrashed, true),
        lt(contentSiteHolds.createdAt, new Date(now.getTime() - TRASH_HOLD_GRACE_MS)),
      ),
    );
  for (const { id } of stale) {
    try {
      const released = await executor.transaction(async (tx) => {
        await lockDriveHolds(tx, id);
        const [drive] = await tx.select({ isTrashed: drives.isTrashed }).from(drives).where(eq(drives.id, id)).limit(1);
        if (!drive || drive.isTrashed) return null;
        return releaseDriveHold({ driveId: id, holder: { driveTrash: true } }, store, tx);
      });
      if (released) outcomes.push(...released.prefixes);
    } catch (error) {
      loggers.api.error('Trash hold reconcile: could not lift the trash hold of a restored drive', error as Error, { driveId: id });
      outcomes.push(failedDrive(id, error));
    }
  }

  return outcomes;
}
