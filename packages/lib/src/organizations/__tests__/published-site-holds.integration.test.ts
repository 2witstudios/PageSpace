/**
 * Content-safety site holds against REAL Postgres with an in-memory object store.
 *
 * A held drive's sites are parked under `suspended/` and must stay there: no publish write, no policy change and
 * no reconcile sweep may put them back until the hold is lifted.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { db, pool } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { contentSiteHolds } from '@pagespace/db/schema/content-safety';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { driveMembers } from '@pagespace/db/schema/members';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';

import type { PublishedObjectStore } from '../published-visibility-core';
import {
  PublishHeldError,
  PublishHiddenError,
  assertPrefixWritable,
  isPrefixVisible,
  parkDriveSites,
  parkUserSites,
  reconcileAllPublishedVisibility,
  reconcileOrgPublishedVisibility,
  releaseDriveHold,
  restoreUserSites,
  UserStillSuspendedError,
  DRIVE_TRASH_HOLDER,
  TRASH_HOLD_GRACE_MS,
  deleteDriveTrashHold,
  listDrivePublishPrefixes,
  reconcileDriveTrashHolds,
} from '../published-visibility';

class MemoryStore implements PublishedObjectStore {
  objects = new Map<string, string>();
  failCopyOn: string | null = null;
  async listKeys(prefix: string) {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async listPrefixes(root: string) {
    const names = new Set<string>();
    for (const k of this.objects.keys()) if (k.startsWith(root)) names.add(k.slice(root.length).split('/')[0]);
    return [...names].sort();
  }
  async exists(key: string) {
    return this.objects.has(key);
  }
  async copy(from: string, to: string) {
    if (this.failCopyOn && from.includes(this.failCopyOn)) throw new Error('store unavailable');
    const body = this.objects.get(from);
    if (body === undefined) throw new Error('NoSuchKey');
    this.objects.set(to, body);
  }
  async remove(key: string) {
    this.objects.delete(key);
  }
}

const run = createId().slice(0, 6).toLowerCase();
const created = { userIds: [] as string[], driveIds: [] as string[], orgIds: [] as string[] };
interface World {
  owner: string;
  personalDrive: string;
  personalSite: string;
  personalDomain: string;
  sharedOrgDrive: string;
  sharedOrgSite: string;
  soloOrgDrive: string;
  soloOrgSite: string;
  unpublishedDrive: string;
  orgId: string;
  store: MemoryStore;
}
let w: World;

async function cleanup() {
  if (created.driveIds.length) {
    await db.delete(contentSiteHolds).where(inArray(contentSiteHolds.driveId, created.driveIds));
    await deleteDrives(inArray(drives.id, created.driveIds));
  }
  if (created.orgIds.length) {
    await db.delete(orgMembers).where(inArray(orgMembers.orgId, created.orgIds));
    await db.delete(orgSubscriptions).where(inArray(orgSubscriptions.orgId, created.orgIds));
    await db.delete(organizations).where(inArray(organizations.id, created.orgIds));
  }
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds));
  created.userIds = [];
  created.driveIds = [];
  created.orgIds = [];
}

beforeEach(async () => {
  const mkUser = async () => {
    const u = await factories.createUser();
    created.userIds.push(u.id);
    return u.id;
  };
  const mkDrive = async (ownerId: string, patch: Partial<typeof drives.$inferInsert>) => {
    const d = await factories.createDrive(ownerId);
    created.driveIds.push(d.id);
    if (Object.keys(patch).length) await db.update(drives).set(patch).where(eq(drives.id, d.id));
    return d.id;
  };
  const owner = await mkUser();
  const colleague = await mkUser();
  const orgId = createId();
  created.orgIds.push(orgId);
  await db.insert(organizations).values({ id: orgId, name: 'Northwind', slug: `hold-${run}-${createId().slice(0, 4)}`, ownerId: owner });
  await factories.createOrgSubscription(orgId);
  await db.insert(orgMembers).values({ orgId, userId: owner, role: 'OWNER' });

  const tag = createId().slice(0, 5).toLowerCase();
  const personalSite = `me-${run}-${tag}`;
  const personalDomain = `me-${run}-${tag}.example.test`;
  const sharedOrgSite = `team-${run}-${tag}`;
  const soloOrgSite = `solo-${run}-${tag}`;
  const personalDrive = await mkDrive(owner, { publishSubdomain: personalSite });
  await db.insert(customDomains).values({ driveId: personalDrive, hostname: personalDomain });
  const sharedOrgDrive = await mkDrive(owner, { orgId, orgVisibility: 'OPEN', publishSubdomain: sharedOrgSite });
  await db.insert(driveMembers).values({ driveId: sharedOrgDrive, userId: colleague, role: 'MEMBER', acceptedAt: new Date() });
  const soloOrgDrive = await mkDrive(owner, { orgId, orgVisibility: 'OPEN', publishSubdomain: soloOrgSite });
  // Neither of these makes the drive shared: a pending invitation and a guest (a redeemed page link) are not members.
  const invitee = await mkUser();
  const guest = await mkUser();
  await db.insert(driveMembers).values([
    { driveId: soloOrgDrive, userId: invitee, role: 'MEMBER', acceptedAt: null },
    { driveId: soloOrgDrive, userId: guest, role: 'GUEST', acceptedAt: new Date() },
  ]);
  const unpublishedDrive = await mkDrive(owner, {});

  const store = new MemoryStore();
  for (const prefix of [personalSite, personalDomain, sharedOrgSite, soloOrgSite]) {
    store.objects.set(`published/${prefix}/index.html`, `home of ${prefix}`);
    store.objects.set(`published/${prefix}/docs/index.html`, `docs of ${prefix}`);
  }
  w = { owner, personalDrive, personalSite, personalDomain, sharedOrgDrive, sharedOrgSite, soloOrgDrive, soloOrgSite, unpublishedDrive, orgId, store };
});

afterEach(cleanup);
afterAll(async () => {
  await cleanup();
  await pool.end();
});

const publicKeys = (prefix: string) => [...w.store.objects.keys()].filter((k) => k.startsWith(`published/${prefix}/`));
const parkedKeys = (prefix: string) => [...w.store.objects.keys()].filter((k) => k.startsWith(`suspended/${prefix}/`));

describe('parkDriveSites', () => {
  it('moves the drive subdomain and every custom domain off the public prefix', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' }, createdBy: 'admin-1' }, w.store);

    expect(publicKeys(w.personalSite)).toEqual([]);
    expect(publicKeys(w.personalDomain)).toEqual([]);
    expect(parkedKeys(w.personalSite)).toHaveLength(2);
    expect(parkedKeys(w.personalDomain)).toHaveLength(2);
    expect(publicKeys(w.soloOrgSite)).toHaveLength(2);
  });

  it('refuses every later publish write into the held drive, with a message that gives no reason', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);

    expect(await isPrefixVisible(w.personalSite)).toBe(false);
    await expect(assertPrefixWritable(w.personalSite)).rejects.toBeInstanceOf(PublishHeldError);
    await expect(assertPrefixWritable(w.personalDomain)).rejects.toBeInstanceOf(PublishHiddenError);
    await expect(assertPrefixWritable(w.personalSite)).rejects.toThrow('Publishing is not available for this site.');
    await expect(assertPrefixWritable(w.soloOrgSite)).resolves.toBeUndefined();
  });

  it('survives the reconcile sweep: a held personal drive is not restored', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    await reconcileAllPublishedVisibility(w.store);

    expect(publicKeys(w.personalSite)).toEqual([]);
    expect(parkedKeys(w.personalSite)).toHaveLength(2);
  });

  it('survives an org policy reconcile that would otherwise make the site visible', async () => {
    await parkDriveSites({ driveId: w.soloOrgDrive, holder: { caseId: 'case-1' } }, w.store);
    await reconcileOrgPublishedVisibility(w.orgId, w.store);

    expect(publicKeys(w.soloOrgSite)).toEqual([]);
    expect(publicKeys(w.sharedOrgSite)).toHaveLength(2);
  });

  it('keeps the hold and reports failure when the store fails part-way, and a rerun finishes', async () => {
    w.store.failCopyOn = w.personalDomain;
    await expect(parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store)).rejects.toThrow(/Could not park/);
    await expect(assertPrefixWritable(w.personalDomain)).rejects.toBeInstanceOf(PublishHeldError);

    w.store.failCopyOn = null;
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    expect(publicKeys(w.personalDomain)).toEqual([]);
  });

  it('is re-parked by the sweep if a publish slipped an object in after the move', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    // A publish that passed the write guard just before the hold existed lands now.
    w.store.objects.set(`published/${w.personalSite}/late/index.html`, 'late');

    await reconcileAllPublishedVisibility(w.store);

    expect(publicKeys(w.personalSite)).toEqual([]);
    expect(parkedKeys(w.personalSite)).toHaveLength(3);
  });
});

describe('releaseDriveHold', () => {
  it('puts every object back and lifts the hold when it was the only one', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    const outcome = await releaseDriveHold({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);

    expect(outcome).toMatchObject({ released: true, remainingHolds: 0 });
    expect(publicKeys(w.personalSite)).toHaveLength(2);
    expect(publicKeys(w.personalDomain)).toHaveLength(2);
    expect(parkedKeys(w.personalSite)).toEqual([]);
    await expect(assertPrefixWritable(w.personalSite)).resolves.toBeUndefined();
  });

  it('keeps the drive parked while another takedown case still holds it', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-2' } }, w.store);

    const first = await releaseDriveHold({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    expect(first).toMatchObject({ released: true, remainingHolds: 1 });
    expect(publicKeys(w.personalSite)).toEqual([]);
    await expect(assertPrefixWritable(w.personalSite)).rejects.toBeInstanceOf(PublishHeldError);

    const second = await releaseDriveHold({ driveId: w.personalDrive, holder: { caseId: 'case-2' } }, w.store);
    expect(second).toMatchObject({ released: true, remainingHolds: 0 });
    expect(publicKeys(w.personalSite)).toHaveLength(2);
  });

  it('restores the sites when the last two holds are lifted at the same moment: one of the two sees it is last', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-2' } }, w.store);
    // Open pool connections first, so the two releases really do run side by side.
    await Promise.all(Array.from({ length: 4 }, () => db.execute(sql`select pg_sleep(0.05)`)));

    const outcomes = await Promise.all([
      releaseDriveHold({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store),
      releaseDriveHold({ driveId: w.personalDrive, holder: { caseId: 'case-2' } }, w.store),
    ]);

    // Counted and deleted apart, both releases count two holds, both leave "one
    // remaining", and the drive ends up with no hold and its sites still parked.
    expect(outcomes.map((o) => o.remainingHolds).sort()).toEqual([0, 1]);
    const holds = await db.select().from(contentSiteHolds).where(eq(contentSiteHolds.driveId, w.personalDrive));
    expect(holds).toEqual([]);
    expect(publicKeys(w.personalSite)).toHaveLength(2);
    expect(parkedKeys(w.personalSite)).toEqual([]);
  });

  it('changes nothing for a holder that has no hold on the drive', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    const outcome = await releaseDriveHold({ driveId: w.personalDrive, holder: { caseId: 'someone-elses-case' } }, w.store);

    expect(outcome).toMatchObject({ released: false, remainingHolds: 1 });
    expect(publicKeys(w.personalSite)).toEqual([]);
  });

  it('keeps the hold when the store fails while restoring', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    w.store.failCopyOn = w.personalSite;

    await expect(releaseDriveHold({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store)).rejects.toThrow(/Could not restore/);
    await expect(assertPrefixWritable(w.personalSite)).rejects.toBeInstanceOf(PublishHeldError);
  });
});

describe('parkUserSites', () => {
  it('parks drives the user owns, and reports rather than parks an org drive with other members', async () => {
    const result = await parkUserSites({ userId: w.owner, createdBy: 'admin-1' }, w.store);

    expect(result.parked.map((d) => d.driveId).sort()).toEqual([w.personalDrive, w.soloOrgDrive].sort());
    expect(result.skipped).toEqual([{ driveId: w.sharedOrgDrive, reason: 'org_drive_with_other_members' }]);
    expect(publicKeys(w.personalSite)).toEqual([]);
    expect(publicKeys(w.soloOrgSite)).toEqual([]);
    expect(publicKeys(w.sharedOrgSite)).toHaveLength(2);
  });

  it('still parks an org drive whose only other rows are a pending invitation and a guest', async () => {
    const result = await parkUserSites({ userId: w.owner }, w.store);
    expect(result.parked.map((d) => d.driveId)).toContain(w.soloOrgDrive);
  });

  it('ignores drives that publish nothing', async () => {
    const result = await parkUserSites({ userId: w.owner }, w.store);
    const touched = [...result.parked.map((d) => d.driveId), ...result.skipped.map((d) => d.driveId)];
    expect(touched).not.toContain(w.unpublishedDrive);
  });

  it('is undone by restoreUserSites once the suspension is lifted', async () => {
    await parkUserSites({ userId: w.owner }, w.store);
    const restored = await restoreUserSites(w.owner, w.store);

    expect(restored.map((d) => d.driveId).sort()).toEqual([w.personalDrive, w.soloOrgDrive].sort());
    expect(publicKeys(w.personalSite)).toHaveLength(2);
  });

  it('refuses to restore while the user is still suspended, and leaves the sites parked', async () => {
    await parkUserSites({ userId: w.owner }, w.store);
    await db.update(users).set({ suspendedAt: new Date(), suspendedReason: 'abuse' }).where(eq(users.id, w.owner));

    await expect(restoreUserSites(w.owner, w.store)).rejects.toBeInstanceOf(UserStillSuspendedError);
    expect(publicKeys(w.personalSite)).toEqual([]);
  });

  it.each([
    ['the takedown came first', async () => {
      await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-7' } }, w.store);
      await parkUserSites({ userId: w.owner }, w.store);
    }],
    ['the suspension came first', async () => {
      await parkUserSites({ userId: w.owner }, w.store);
      await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-7' } }, w.store);
    }],
  ])('lifting the suspension does not republish a drive a takedown also holds (%s)', async (_label, arrange) => {
    await arrange();
    const restored = await restoreUserSites(w.owner, w.store);

    expect(restored.find((d) => d.driveId === w.personalDrive)).toMatchObject({ released: true, remainingHolds: 1 });
    expect(publicKeys(w.personalSite)).toEqual([]);
    await expect(assertPrefixWritable(w.personalSite)).rejects.toBeInstanceOf(PublishHeldError);
    // The drive only the suspension held is back.
    expect(publicKeys(w.soloOrgSite)).toHaveLength(2);

    // And the takedown's own restore then brings it back.
    await releaseDriveHold({ driveId: w.personalDrive, holder: { caseId: 'case-7' } }, w.store);
    expect(publicKeys(w.personalSite)).toHaveLength(2);
  });

  it('lifting a takedown hold does not republish a drive whose owner is still suspended', async () => {
    await parkUserSites({ userId: w.owner }, w.store);
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-7' } }, w.store);

    const outcome = await releaseDriveHold({ driveId: w.personalDrive, holder: { caseId: 'case-7' } }, w.store);

    expect(outcome).toMatchObject({ released: true, remainingHolds: 1 });
    expect(publicKeys(w.personalSite)).toEqual([]);
  });
});

describe('drive trash holds', () => {
  const trashHolds = (driveId: string) =>
    db.select().from(contentSiteHolds).where(eq(contentSiteHolds.driveId, driveId)).then((rows) => rows.filter((r) => r.holder === DRIVE_TRASH_HOLDER));
  const setTrashed = (driveId: string, isTrashed: boolean) =>
    db.update(drives).set({ isTrashed, trashedAt: isTrashed ? new Date() : null }).where(eq(drives.id, driveId));
  const ageTrashHold = (driveId: string) =>
    db
      .update(contentSiteHolds)
      .set({ createdAt: new Date(Date.now() - TRASH_HOLD_GRACE_MS - 60_000) })
      .where(eq(contentSiteHolds.driveId, driveId));

  it('trashing parks the subdomain AND every custom domain, refuses publish writes, and is recorded as drive_trash', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { driveTrash: true }, createdBy: w.owner }, w.store);

    expect(publicKeys(w.personalSite)).toEqual([]);
    expect(publicKeys(w.personalDomain)).toEqual([]);
    expect(parkedKeys(w.personalSite)).toHaveLength(2);
    expect(parkedKeys(w.personalDomain)).toHaveLength(2);
    await expect(assertPrefixWritable(w.personalDomain)).rejects.toBeInstanceOf(PublishHeldError);
    expect(await trashHolds(w.personalDrive)).toEqual([expect.objectContaining({ source: 'drive_trash', createdBy: w.owner })]);
  });

  it('restoring brings the site back exactly as it was', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { driveTrash: true } }, w.store);
    const outcome = await releaseDriveHold({ driveId: w.personalDrive, holder: { driveTrash: true } }, w.store);

    expect(outcome).toMatchObject({ released: true, remainingHolds: 0 });
    expect(publicKeys(w.personalSite)).toHaveLength(2);
    expect(publicKeys(w.personalDomain)).toHaveLength(2);
    await expect(assertPrefixWritable(w.personalSite)).resolves.toBeUndefined();
  });

  it('restoring a drive a takedown case also holds keeps it offline', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    await parkDriveSites({ driveId: w.personalDrive, holder: { driveTrash: true } }, w.store);

    const outcome = await releaseDriveHold({ driveId: w.personalDrive, holder: { driveTrash: true } }, w.store);
    expect(outcome).toMatchObject({ released: true, remainingHolds: 1 });
    expect(publicKeys(w.personalSite)).toEqual([]);
  });

  it('the sweep holds and parks a trashed drive that has no trash hold (a drive trashed before trash holds existed)', async () => {
    await setTrashed(w.personalDrive, true);
    await setTrashed(w.unpublishedDrive, true);

    await reconcileDriveTrashHolds(w.store);

    expect(await trashHolds(w.personalDrive)).toHaveLength(1);
    expect(publicKeys(w.personalSite)).toEqual([]);
    expect(publicKeys(w.personalDomain)).toEqual([]);
    // A drive that publishes nothing gets no hold row.
    expect(await trashHolds(w.unpublishedDrive)).toEqual([]);
    // Untrashed drives are untouched.
    expect(publicKeys(w.sharedOrgSite)).toHaveLength(2);
  });

  it('the full sweep keeps a trashed drive parked', async () => {
    await setTrashed(w.personalDrive, true);
    await reconcileAllPublishedVisibility(w.store);
    expect(publicKeys(w.personalSite)).toEqual([]);
    expect(parkedKeys(w.personalSite)).toHaveLength(2);
  });

  it('the sweep lifts an old trash hold on a drive that is no longer trashed', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { driveTrash: true } }, w.store);
    await ageTrashHold(w.personalDrive);

    await reconcileDriveTrashHolds(w.store);

    expect(await trashHolds(w.personalDrive)).toEqual([]);
    expect(publicKeys(w.personalSite)).toHaveLength(2);
  });

  it('the sweep leaves a fresh trash hold alone: trashing places the hold a moment before it flags the drive', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { driveTrash: true } }, w.store);

    await reconcileDriveTrashHolds(w.store);

    expect(await trashHolds(w.personalDrive)).toHaveLength(1);
    expect(publicKeys(w.personalSite)).toEqual([]);
  });

  it('the sweep never lifts the trash hold of a drive that is still trashed, however old', async () => {
    await setTrashed(w.personalDrive, true);
    await parkDriveSites({ driveId: w.personalDrive, holder: { driveTrash: true } }, w.store);
    await ageTrashHold(w.personalDrive);

    await reconcileDriveTrashHolds(w.store);

    expect(await trashHolds(w.personalDrive)).toHaveLength(1);
    expect(publicKeys(w.personalSite)).toEqual([]);
  });

  it('lists every prefix a drive publishes under, and a permanent delete drops only the trash hold', async () => {
    expect((await listDrivePublishPrefixes(w.personalDrive)).sort()).toEqual([w.personalDomain, w.personalSite].sort());
    expect(await listDrivePublishPrefixes(w.unpublishedDrive)).toEqual([]);

    await parkDriveSites({ driveId: w.personalDrive, holder: { driveTrash: true } }, w.store);
    await parkDriveSites({ driveId: w.personalDrive, holder: { caseId: 'case-1' } }, w.store);
    await deleteDriveTrashHold(w.personalDrive);
    // The takedown case's hold is part of the case record and stays.
    const left = await db.select().from(contentSiteHolds).where(eq(contentSiteHolds.driveId, w.personalDrive));
    expect(left.map((h) => h.holder)).toEqual(['case:case-1']);
  });

  it('placing a trash hold again restarts its grace window, so the sweep cannot lift it before the drive is flagged', async () => {
    await parkDriveSites({ driveId: w.personalDrive, holder: { driveTrash: true } }, w.store);
    await ageTrashHold(w.personalDrive);

    // Trashed again: the hold is re-placed a moment before the flag, and the sweep runs in between.
    await parkDriveSites({ driveId: w.personalDrive, holder: { driveTrash: true } }, w.store);
    await reconcileDriveTrashHolds(w.store);

    expect(await trashHolds(w.personalDrive)).toHaveLength(1);
    expect(publicKeys(w.personalSite)).toEqual([]);
  });
});
