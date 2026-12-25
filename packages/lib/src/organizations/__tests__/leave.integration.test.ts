/**
 * Leave and delete cascades against real Postgres (Spec O-7, O-8, ORG-6).
 *
 * The property only a database can prove: drives.ownerId is ON DELETE CASCADE, so deleting a
 * lead's users row hard-deletes an org drive unless the lead is reassigned first, in the same
 * transaction. A mocked executor would stay green with the reassignment removed.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly when none is reachable (requireDb).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db, pool } from '@pagespace/db/db';
import { and, eq, inArray, isNotNull, sql } from '@pagespace/db/operators';
import { users, mcpTokens } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveMembers, driveAgentMembers, mcpTokenDrives } from '@pagespace/db/schema/members';
import { driveShareLinks, pageShareLinks } from '@pagespace/db/schema/share-links';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { leaveOrganization, reassignLedOrgDrives, LeaveOrganizationRefusedError } from '../leave';
import { accountRepository } from '../../repositories/account-repository';
import { getUserDriveAccess } from '../../permissions/permissions';
import { changeOrgDriveLead } from '../../services/org-drive-service';
import { orgDriveServiceDeps } from '../../services/org-drive-service-deps';
import { updateDriveLastAccessed } from '../../services/drive-service';
import { credentialActor } from '../../permissions/access-actor';

let dbAvailable = false;
const createdUserIds: string[] = [];
const createdOrgIds: string[] = [];

async function user() {
  const u = await factories.createUser();
  createdUserIds.push(u.id);
  return u;
}

async function orgWith(ownerId: string, memberIds: string[]) {
  const [org] = await db.insert(organizations).values({
    name: 'Northwind Labs',
    slug: `northwind-${createId()}`,
    ownerId,
    // [D-OW-41] Explicitly on: this suite is about the leave cascade, not the guests default (approve).
    policies: { guests: 'on' },
  }).returning();
  createdOrgIds.push(org.id);
  await db.insert(orgMembers).values([
    { orgId: org.id, userId: ownerId, role: 'OWNER' },
    ...memberIds.map((userId) => ({ orgId: org.id, userId, role: 'MEMBER' as const })),
  ]);
  return org;
}

/** One of each artifact the leaver can hand out, in `driveId`, created by `userId`. */
async function seedArtifacts(driveId: string, userId: string, agentHomeDriveId: string) {
  const agent = await factories.createPage(agentHomeDriveId, { type: 'AI_CHAT' });
  const [agentMembership] = await db.insert(driveAgentMembers)
    .values({ driveId, agentPageId: agent.id, addedBy: userId }).returning();
  const [driveLink] = await db.insert(driveShareLinks)
    .values({ driveId, token: `dl-${createId()}`, createdBy: userId }).returning();
  const page = await factories.createPage(driveId);
  const [pageLink] = await db.insert(pageShareLinks)
    .values({ pageId: page.id, token: `pl-${createId()}`, permissions: ['VIEW'], createdBy: userId }).returning();
  const [token] = await db.insert(mcpTokens)
    .values({ userId, tokenHash: `h-${createId()}`, tokenPrefix: 'mcp_', name: 'key' }).returning();
  const [tokenDrive] = await db.insert(mcpTokenDrives)
    .values({ tokenId: token.id, driveId }).returning();
  return { agentMembership, driveLink, pageLink, tokenDrive };
}

async function artifactsPresent(a: Awaited<ReturnType<typeof seedArtifacts>>) {
  const [agent, dl, pl, td] = await Promise.all([
    db.select().from(driveAgentMembers).where(eq(driveAgentMembers.id, a.agentMembership.id)),
    db.select().from(driveShareLinks).where(eq(driveShareLinks.id, a.driveLink.id)),
    db.select().from(pageShareLinks).where(eq(pageShareLinks.id, a.pageLink.id)),
    db.select().from(mcpTokenDrives).where(eq(mcpTokenDrives.id, a.tokenDrive.id)),
  ]);
  return {
    agentMembership: agent.length === 1,
    driveShareLink: dl.length === 1,
    pageShareLink: pl.length === 1,
    mcpTokenDriveRow: td.length === 1,
  };
}

/** The former-lead data check: OWNER self-heal rows on org drives, for the given users. */
async function ownerRowsOnOrgDrives(userIds: string[]) {
  return db
    .select({ driveId: driveMembers.driveId, userId: driveMembers.userId })
    .from(driveMembers)
    .innerJoin(drives, eq(drives.id, driveMembers.driveId))
    .where(and(eq(driveMembers.role, 'OWNER'), isNotNull(drives.orgId), inArray(driveMembers.userId, userIds)));
}

const allPresent = { agentMembership: true, driveShareLink: true, pageShareLink: true, mcpTokenDriveRow: true };
const allGone = { agentMembership: false, driveShareLink: false, pageShareLink: false, mcpTokenDriveRow: false };

describe('leave and delete cascades (Postgres)', () => {
  beforeAll(async () => {
    try {
      await db.select().from(users).limit(1);
      dbAvailable = true;
    } catch (error) {
      requireDb('leave.integration.test.ts', error);
    }
  });

  afterAll(async () => {
    try {
      if (!dbAvailable) return;
      // drives.orgId and organizations.ownerId both RESTRICT: drives, then orgs, then users.
      if (createdOrgIds.length > 0) {
        await deleteDrives(inArray(drives.orgId, createdOrgIds));
        await db.delete(organizations).where(inArray(organizations.id, createdOrgIds));
      }
      if (createdUserIds.length > 0) await db.delete(users).where(inArray(users.id, createdUserIds));
    } finally {
      // The integration run imports db once per file in one fork; an unclosed pool per file
      // exhausts Postgres max_connections for the suites that run after this one.
      await pool.end();
    }
  });

  it('O-7 a public leave completes while an idempotent public lead change waits to check the departing target, without a member/drive lock cycle', async () => {
    const owner = await user();
    const lead = await user();
    const org = await orgWith(owner.id, [lead.id]);
    const drive = await factories.createDrive(lead.id, { orgId: org.id });
    let arrived!: () => void;
    let release!: () => void;
    const atTarget = new Promise<void>(resolve => { arrived = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    let handoverPid = 0;
    let targetCalls = 0;
    const handover = changeOrgDriveLead(owner.id, drive.id, { newLeadId: lead.id }, {
      ...orgDriveServiceDeps,
      getOrgRole: async (tx, orgId, userId) => {
        if (userId === lead.id && ++targetCalls === 1) {
          const pid = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
          handoverPid = Number(pid.rows[0].pid);
          arrived();
          await resume;
        }
        return orgDriveServiceDeps.getOrgRole(tx, orgId, userId);
      },
    }).then(result => ({ result }), error => ({ error }));
    let leave: ReturnType<typeof leaveOrganization> | undefined;
    let leaveFinished = false;
    let blockedOnHandover = false;
    try {
      await Promise.race([atTarget, handover.then(() => { throw new Error('Lead change completed before the target barrier'); })]);
      leave = leaveOrganization(lead.id, org.id);
      // Catch immediately so a genuine deadlock refusal remains an asserted result.
      const leaving = leave.then(result => { leaveFinished = true; return { result }; }, error => { leaveFinished = true; return { error }; });
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND ${handoverPid} = ANY(pg_blocking_pids(pid))`);
        blockedOnHandover = waiting.rows.length > 0;
        expect(leaveFinished || blockedOnHandover).toBe(true);
      }, { timeout: 5000 });
      // A handover awaiting target membership must not already hold the drive
      // that a leave, after locking that membership, needs to reassign.
      expect(blockedOnHandover).toBe(false);
      release();
      expect(await leaving).toMatchObject({ result: { ok: true } });
      expect(await handover).toMatchObject({ result: { ok: false, code: 'TARGET_NOT_ORG_MEMBER', status: 409 } });
      expect(await db.select().from(orgMembers).where(and(eq(orgMembers.orgId, org.id), eq(orgMembers.userId, lead.id)))).toEqual([]);
      expect((await db.select().from(drives).where(eq(drives.id, drive.id)))[0].ownerId).toBe(owner.id);
    } finally {
      release();
      await Promise.allSettled([leave, handover]);
    }
  }, 15000);

  it('O-8 leaving an org revokes all four artifact types the leaver handed out in its drives', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const leaver = await user();
    const org = await orgWith(owner.id, [leaver.id]);
    const orgDrive = await factories.createDrive(owner.id, { orgId: org.id });
    const leaverHome = await factories.createDrive(leaver.id);
    const [orgRow] = await db.insert(driveMembers)
      .values({ driveId: orgDrive.id, userId: leaver.id, source: 'org', acceptedAt: new Date() }).returning();
    const seeded = await seedArtifacts(orgDrive.id, leaver.id, leaverHome.id);
    expect(await artifactsPresent(seeded)).toEqual(allPresent);

    const result = await leaveOrganization(leaver.id, org.id);

    expect(result).toMatchObject({
      ok: true,
      revoked: { orgMembershipRows: 1, agentMemberships: 1, driveShareLinks: 1, pageShareLinks: 1, mcpTokenDriveRows: 1 },
    });
    expect(await artifactsPresent(seeded)).toEqual(allGone);
    expect(await db.select().from(driveMembers).where(eq(driveMembers.id, orgRow.id))).toEqual([]);
    expect(await db.select().from(orgMembers)
      .where(and(eq(orgMembers.orgId, org.id), eq(orgMembers.userId, leaver.id)))).toEqual([]);
  });

  it('O-8 a leaver\'s own invite rows and artifacts in non-org drives are untouched, as are other members\' in the org', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const leaver = await user();
    const outsider = await user();
    const colleague = await user();
    const org = await orgWith(owner.id, [leaver.id, colleague.id]);
    const orgDrive = await factories.createDrive(owner.id, { orgId: org.id });
    const personalDrive = await factories.createDrive(outsider.id);
    const leaverHome = await factories.createDrive(leaver.id);
    const colleagueHome = await factories.createDrive(colleague.id);
    const invite = await factories.createDriveMember(personalDrive.id, leaver.id, { source: 'invite' });
    const outside = await seedArtifacts(personalDrive.id, leaver.id, leaverHome.id);
    const colleagues = await seedArtifacts(orgDrive.id, colleague.id, colleagueHome.id);

    const result = await leaveOrganization(leaver.id, org.id);

    expect(result.ok).toBe(true);
    expect(await artifactsPresent(outside)).toEqual(allPresent);
    expect(await artifactsPresent(colleagues)).toEqual(allPresent);
    expect(await db.select().from(driveMembers).where(eq(driveMembers.id, invite.id))).toHaveLength(1);
  });

  it('O-8 a leaver\'s invite-sourced membership in an org drive survives leave, so they keep access as a guest', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const leaver = await user();
    const org = await orgWith(owner.id, [leaver.id]);
    const privateOrgDrive = await factories.createDrive(owner.id, { orgId: org.id, orgVisibility: 'PRIVATE' });
    const invite = await factories.createDriveMember(privateOrgDrive.id, leaver.id, { source: 'invite' });

    const result = await leaveOrganization(leaver.id, org.id);

    expect(result).toMatchObject({ ok: true, revoked: { orgMembershipRows: 0 } });
    expect(await db.select().from(driveMembers).where(eq(driveMembers.id, invite.id))).toHaveLength(1);
    expect(await getUserDriveAccess(credentialActor(leaver.id, null), privateOrgDrive.id)).toBe(true);
  });

  it('O-7 leaving an org reassigns the drives the leaver leads to the org Owner with an audit event', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const lead = await user();
    const org = await orgWith(owner.id, [lead.id]);
    const led = await factories.createDrive(lead.id, { orgId: org.id });
    const personal = await factories.createDrive(lead.id);

    const result = await leaveOrganization(lead.id, org.id);

    expect(result).toMatchObject({ ok: true, reassigned: [{ driveId: led.id, fromUserId: lead.id, toUserId: owner.id }] });
    const [after] = await db.select({ ownerId: drives.ownerId }).from(drives).where(eq(drives.id, led.id));
    expect(after.ownerId).toBe(owner.id);
    const [personalAfter] = await db.select({ ownerId: drives.ownerId }).from(drives).where(eq(drives.id, personal.id));
    expect(personalAfter.ownerId).toBe(lead.id);
    const events = await db.select().from(activityLogs)
      .where(and(eq(activityLogs.resourceId, led.id), eq(activityLogs.operation, 'ownership_transfer')));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      previousValues: { ownerId: lead.id },
      newValues: { ownerId: owner.id },
      metadata: { orgId: org.id, reason: 'left_org' },
    });
  });

  it('O-8 an org Owner cannot leave and nothing changes', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const org = await orgWith(owner.id, []);

    expect(await leaveOrganization(owner.id, org.id)).toEqual({ ok: false, reason: 'OWNER_MUST_TRANSFER' });
    expect(await db.select().from(orgMembers).where(eq(orgMembers.orgId, org.id))).toHaveLength(1);
  });

  it('ORG-6 (partial) deleting a lead\'s account keeps the org drive and makes the org Owner its lead', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const lead = await user();
    const org = await orgWith(owner.id, [lead.id]);
    const led = await factories.createDrive(lead.id, { orgId: org.id });
    const trashedLed = await factories.createDrive(lead.id, { orgId: org.id, isTrashed: true, trashedAt: new Date() });

    await accountRepository.deleteUser(lead.id);

    expect(await db.select().from(users).where(eq(users.id, lead.id))).toEqual([]);
    const after = await db.select({ id: drives.id, ownerId: drives.ownerId, orgId: drives.orgId })
      .from(drives).where(inArray(drives.id, [led.id, trashedLed.id]));
    expect(after).toHaveLength(2);
    for (const d of after) expect(d).toMatchObject({ ownerId: owner.id, orgId: org.id });
    const events = await db.select().from(activityLogs)
      .where(and(eq(activityLogs.resourceId, led.id), eq(activityLogs.operation, 'ownership_transfer')));
    expect(events[0]).toMatchObject({ userId: null, metadata: { orgId: org.id, reason: 'account_deleted' } });
    expect(events[0].actorEmail).not.toBe(lead.email);
  });

  it('ORG-6 (partial) deleteUser refuses an org Owner and rolls back the orgs it had already left', async () => {
    if (!dbAvailable) return;
    const ownerX = await user();
    const person = await user();
    const home = await factories.createDrive(person.id);
    // X: person is a MEMBER leading a drive, joined first so X is left before Y refuses.
    const orgX = await orgWith(ownerX.id, []);
    await db.insert(orgMembers).values({
      orgId: orgX.id, userId: person.id, role: 'MEMBER', joinedAt: new Date('2026-01-01T00:00:00Z'),
    });
    const led = await factories.createDrive(person.id, { orgId: orgX.id });
    const otherX = await factories.createDrive(ownerX.id, { orgId: orgX.id });
    const [orgRow] = await db.insert(driveMembers)
      .values({ driveId: otherX.id, userId: person.id, source: 'org', acceptedAt: new Date() }).returning();
    const seeded = await seedArtifacts(otherX.id, person.id, home.id);
    // Y: person is the OWNER, joined later.
    const [orgY] = await db.insert(organizations).values({
      name: 'Owned Org', slug: `owned-${createId()}`, ownerId: person.id,
    }).returning();
    createdOrgIds.push(orgY.id);
    await db.insert(orgMembers).values({
      orgId: orgY.id, userId: person.id, role: 'OWNER', joinedAt: new Date('2026-02-01T00:00:00Z'),
    });

    expect(await accountRepository.getOwnedOrganizationNames(person.id)).toEqual([orgY.name]);
    await expect(accountRepository.deleteUser(person.id)).rejects.toBeInstanceOf(LeaveOrganizationRefusedError);

    expect(await db.select().from(users).where(eq(users.id, person.id))).toHaveLength(1);
    expect(await db.select().from(orgMembers)
      .where(and(eq(orgMembers.orgId, orgX.id), eq(orgMembers.userId, person.id)))).toHaveLength(1);
    const [ledAfter] = await db.select({ ownerId: drives.ownerId }).from(drives).where(eq(drives.id, led.id));
    expect(ledAfter.ownerId).toBe(person.id);
    expect(await db.select().from(driveMembers).where(eq(driveMembers.id, orgRow.id))).toHaveLength(1);
    expect(await artifactsPresent(seeded)).toEqual(allPresent);
    expect(await db.select().from(activityLogs)
      .where(and(eq(activityLogs.resourceId, led.id), eq(activityLogs.operation, 'ownership_transfer')))).toEqual([]);
  });

  it('ORG-6 (partial) erasure drive disposition never counts or deletes an org drive the user leads', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const lead = await user();
    const org = await orgWith(owner.id, [lead.id]);
    const soloOrgDrive = await factories.createDrive(lead.id, { orgId: org.id });
    const soloPersonal = await factories.createDrive(lead.id);

    expect((await accountRepository.getOwnedDrives(lead.id)).map((d) => d.id)).toEqual([soloPersonal.id]);
    await accountRepository.checkAndDeleteSoloDrives(lead.id, async () => undefined);

    expect(await db.select().from(drives).where(eq(drives.id, soloOrgDrive.id))).toHaveLength(1);
    expect(await db.select().from(drives).where(eq(drives.id, soloPersonal.id))).toEqual([]);
  });

  it('ORG-6 (partial) a lead who leaves the org keeps no OWNER row on its drives', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const lead = await user();
    const otherOwner = await user();
    const org = await orgWith(owner.id, [lead.id]);
    const otherOrg = await orgWith(otherOwner.id, [lead.id]);
    // The drive they lead now, with the self-heal row updateDriveLastAccessed used to write for it.
    const led = await factories.createDrive(lead.id, { orgId: org.id });
    const [ledRow] = await db.insert(driveMembers)
      .values({ driveId: led.id, userId: lead.id, role: 'OWNER', acceptedAt: new Date() }).returning();
    // A drive of this org they led before (its lead already moved to the Owner), row left behind.
    const formerlyLed = await factories.createDrive(owner.id, { orgId: org.id });
    await db.insert(driveMembers).values({ driveId: formerlyLed.id, userId: lead.id, role: 'OWNER', acceptedAt: new Date() });
    // Their own personal drive and another org's drive keep their rows: leaving this org is not those.
    const personal = await factories.createDrive(lead.id);
    const [personalRow] = await db.insert(driveMembers)
      .values({ driveId: personal.id, userId: lead.id, role: 'OWNER', acceptedAt: new Date() }).returning();
    const otherOrgDrive = await factories.createDrive(otherOwner.id, { orgId: otherOrg.id });
    const [otherOrgRow] = await db.insert(driveMembers)
      .values({ driveId: otherOrgDrive.id, userId: lead.id, role: 'OWNER', acceptedAt: new Date() }).returning();

    const result = await leaveOrganization(lead.id, org.id);

    expect(result).toMatchObject({ ok: true, revoked: { formerLeadOwnerRows: 2 }, reassigned: [{ driveId: led.id }] });
    expect(await db.select().from(driveMembers).where(eq(driveMembers.id, ledRow.id))).toEqual([]);
    expect(await ownerRowsOnOrgDrives([lead.id])).toEqual([{ driveId: otherOrgDrive.id, userId: lead.id }]);
    expect(await db.select().from(driveMembers).where(inArray(driveMembers.id, [personalRow.id, otherOrgRow.id]))).toHaveLength(2);
  });

  it('ORG-6 (partial) reassigning a lead\'s org drives (account deletion) removes their OWNER row on each drive it reassigns, in the same transaction', async () => {
    if (!dbAvailable) return;
    const ownerA = await user();
    const ownerB = await user();
    const lead = await user();
    const orgA = await orgWith(ownerA.id, [lead.id]);
    const orgB = await orgWith(ownerB.id, [lead.id]);
    const driveA = await factories.createDrive(lead.id, { orgId: orgA.id });
    const driveB = await factories.createDrive(lead.id, { orgId: orgB.id });
    const personal = await factories.createDrive(lead.id);
    for (const d of [driveA, driveB, personal]) {
      await db.insert(driveMembers).values({ driveId: d.id, userId: lead.id, role: 'OWNER', acceptedAt: new Date() });
    }

    // A transaction that rolls back after the reassignment takes the row removal with it.
    await expect(db.transaction(async (tx) => {
      await reassignLedOrgDrives(lead.id, tx);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await ownerRowsOnOrgDrives([lead.id])).toHaveLength(2);

    await db.transaction((tx) => reassignLedOrgDrives(lead.id, tx, { reason: 'account_deleted' }));

    expect(await ownerRowsOnOrgDrives([lead.id])).toEqual([]);
    expect(await db.select().from(driveMembers)
      .where(and(eq(driveMembers.driveId, personal.id), eq(driveMembers.userId, lead.id)))).toHaveLength(1);
  });

  it('ORG-6 (partial) updateDriveLastAccessed never writes an OWNER self-heal row for an org drive, and still does for a personal drive', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const lead = await user();
    const org = await orgWith(owner.id, [lead.id]);
    const orgDrive = await factories.createDrive(lead.id, { orgId: org.id });
    const personal = await factories.createDrive(lead.id);

    await updateDriveLastAccessed(lead.id, orgDrive.id);
    await updateDriveLastAccessed(lead.id, personal.id);

    expect(await ownerRowsOnOrgDrives([lead.id])).toEqual([]);
    expect(await db.select({ role: driveMembers.role }).from(driveMembers)
      .where(and(eq(driveMembers.driveId, personal.id), eq(driveMembers.userId, lead.id)))).toEqual([{ role: 'OWNER' }]);

    // A member's own row on the org drive still records the visit.
    const [memberRow] = await db.insert(driveMembers)
      .values({ driveId: orgDrive.id, userId: owner.id, role: 'MEMBER', source: 'org', acceptedAt: new Date() }).returning();
    await updateDriveLastAccessed(owner.id, orgDrive.id);
    const [visited] = await db.select({ lastAccessedAt: driveMembers.lastAccessedAt }).from(driveMembers).where(eq(driveMembers.id, memberRow.id));
    expect(visited.lastAccessedAt).not.toBeNull();
  });

  it('O-7 a leaving lead waiting on a held org row does not already hold the drive it leads, the org-before-drive order joins and moves use', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const lead = await user();
    const org = await orgWith(owner.id, [lead.id]);
    const led = await factories.createDrive(lead.id, { orgId: org.id });

    // Hold the org row the way acceptInvitation and deleteOrganization do.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked: () => void = () => {};
    const orgLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, org.id)).for('update');
      locked();
      await held;
    });
    await orgLocked;

    const leaving = leaveOrganization(lead.id, org.id);
    let leaveSettled = false;
    void leaving.finally(() => { leaveSettled = true; }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    // It waits on the org row (its Owner must not change under the reassignment)…
    const waitedOnOrg = !leaveSettled;
    // …without already holding the drive row, which would close a lock cycle.
    const driveRowFree = await db.transaction(async (tx) => {
      try {
        await tx.execute(sql`select id from drives where id = ${led.id} for update nowait`);
        return true;
      } catch {
        return false;
      }
    });

    release();
    await holder;
    expect(waitedOnOrg).toBe(true);
    expect(driveRowFree).toBe(true);
    expect(await leaving).toMatchObject({ ok: true, reassigned: [{ driveId: led.id, toUserId: owner.id }] });
  });

  it('O-7 a leaving lead needs the org row only shared: a concurrent move or drive creation holding it shared does not block the reassignment', async () => {
    if (!dbAvailable) return;
    const owner = await user();
    const lead = await user();
    const org = await orgWith(owner.id, [lead.id]);
    const led = await factories.createDrive(lead.id, { orgId: org.id });

    // Share the org row the way createOrgDrive, moveDriveToOrg and moveDriveOutOfOrg do.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked: () => void = () => {};
    const orgShared = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, org.id)).for('share');
      locked();
      await held;
    });
    await orgShared;

    // The leave must finish while the share is still held. A leave that wanted the row
    // exclusively would wait for `release()`, which only runs after this race, so it can
    // only lose: the deadline is a hang guard, not a timing assumption.
    const leaving = leaveOrganization(lead.id, org.id);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const whileShared = await Promise.race([
      leaving.then((result) => ({ finished: true as const, result })),
      new Promise<{ finished: false }>((resolve) => { deadline = setTimeout(() => resolve({ finished: false }), 10_000); }),
    ]);
    clearTimeout(deadline);

    release();
    await holder;
    expect(whileShared.finished).toBe(true);
    expect(await leaving).toMatchObject({ ok: true, reassigned: [{ driveId: led.id, toUserId: owner.id }] });
  });

  it('O-7 reassignLedOrgDrives with no org given reassigns led drives across every org, each to its own Owner', async () => {
    if (!dbAvailable) return;
    const ownerA = await user();
    const ownerB = await user();
    const lead = await user();
    const orgA = await orgWith(ownerA.id, [lead.id]);
    const orgB = await orgWith(ownerB.id, [lead.id]);
    const driveA = await factories.createDrive(lead.id, { orgId: orgA.id });
    const driveB = await factories.createDrive(lead.id, { orgId: orgB.id });

    await db.transaction((tx) => reassignLedOrgDrives(lead.id, tx));

    const rows = await db.select({ id: drives.id, ownerId: drives.ownerId })
      .from(drives).where(inArray(drives.id, [driveA.id, driveB.id]));
    expect(Object.fromEntries(rows.map((r) => [r.id, r.ownerId])))
      .toEqual({ [driveA.id]: ownerA.id, [driveB.id]: ownerB.id });
  });
});
