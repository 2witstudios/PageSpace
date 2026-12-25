/**
 * Integration tests for `loadAppShell`.
 *
 * Requires a running Postgres database with the latest migrations applied.
 * Run via:
 *   ./scripts/test-with-db.sh
 *   bun run --filter '@pagespace/lib' test -- src/services/__tests__/app-shell-service.integration.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { db, pool } from '@pagespace/db/db';
import { users } from '@pagespace/db/schema/auth';
import { channelMessages } from '@pagespace/db/schema/chat';
import { drives, pages } from '@pagespace/db/schema/core';
import { pagePermissions, driveMembers } from '@pagespace/db/schema/members';
import { connections } from '@pagespace/db/schema/social';
import { loadAppShell } from '../app-shell-service';
import { cleanupNorthwind, northwind } from '../../permissions/__tests__/fixtures/northwind-org-drives';
import { credentialActor } from '../../permissions/access-actor';


describe('loadAppShell (integration)', () => {
  // Each integration file gets its own pool in the shared fork; release it so later files keep
  // their connections (lib test:integration runs every file in one fork).
  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    // FK-order delete to avoid cascade contention.
    await db.delete(channelMessages);
    await db.delete(connections);
    await db.delete(pagePermissions);
    await db.delete(pages);
    await db.delete(driveMembers);
    await deleteDrives(undefined);
    await db.delete(users);
  });

  it('returns user identity, owned + member drives, drive members, and connections', async () => {
    const callerUser = await factories.createUser();
    const ownerUser = await factories.createUser();
    const peerUser = await factories.createUser();

    const ownDrive = await factories.createDrive(callerUser.id, { name: 'My Drive' });
    const sharedDrive = await factories.createDrive(ownerUser.id, { name: 'Shared Drive' });
    await factories.createDriveMember(sharedDrive.id, callerUser.id, { role: 'ADMIN' });

    await db.insert(connections).values({
      user1Id: callerUser.id,
      user2Id: peerUser.id,
      requestedBy: callerUser.id,
      status: 'ACCEPTED',
      acceptedAt: new Date(),
    });

    const shell = await loadAppShell(credentialActor(callerUser.id, null));

    expect(shell.user.id).toBe(callerUser.id);
    expect(shell.user.email).toBe(callerUser.email);

    const driveIds = shell.drives.map((d) => d.id).sort();
    expect(driveIds).toEqual([ownDrive.id, sharedDrive.id].sort());

    const ownEntry = shell.drives.find((d) => d.id === ownDrive.id)!;
    expect(ownEntry.isOwned).toBe(true);
    expect(ownEntry.role).toBe('OWNER');

    const sharedEntry = shell.drives.find((d) => d.id === sharedDrive.id)!;
    expect(sharedEntry.isOwned).toBe(false);
    expect(sharedEntry.role).toBe('ADMIN');

    expect(shell.driveMembers.some((m) => m.driveId === sharedDrive.id && m.userId === callerUser.id)).toBe(true);

    expect(shell.connections).toHaveLength(1);
    expect(shell.connections[0].peerUserId).toBe(peerUser.id);
    expect(shell.connections[0].initiatedByCaller).toBe(true);
    expect(shell.connections[0].status).toBe('ACCEPTED');

    expect(shell.activeDrive).toBeUndefined();
    expect(shell.currentPage).toBeUndefined();
    expect(typeof shell.generatedAt).toBe('string');
  });

  it('does not leak data from drives the caller has no access to', async () => {
    const callerUser = await factories.createUser();
    const otherUser = await factories.createUser();

    const callerDrive = await factories.createDrive(callerUser.id);
    const otherDrive = await factories.createDrive(otherUser.id);
    await factories.createPage(otherDrive.id);

    const shell = await loadAppShell(credentialActor(callerUser.id, null));

    expect(shell.drives.map((d) => d.id)).toEqual([callerDrive.id]);
    expect(shell.driveMembers.every((m) => m.driveId === callerDrive.id)).toBe(true);
  });

  it('does NOT surface a drive in the shell when the caller only has an explicit page grant', async () => {
    // A single-page grant in a drive the user does not belong to must not pull
    // the drive's summary or member list into the shell payload. Page-level
    // access still flows through loadPagePayload / accessible_page_ids_for_user.
    const callerUser = await factories.createUser();
    const otherOwner = await factories.createUser();
    const otherMember = await factories.createUser();
    const otherDrive = await factories.createDrive(otherOwner.id, { name: 'Not Mine' });
    const sharedPage = await factories.createPage(otherDrive.id, { title: 'Shared' });
    await factories.createDriveMember(otherDrive.id, otherMember.id, { role: 'MEMBER' });
    await factories.createPagePermission(sharedPage.id, callerUser.id, {
      canView: true,
      canEdit: false,
      canShare: false,
      canDelete: false,
    });

    const shell = await loadAppShell(credentialActor(callerUser.id, null), { activeDriveId: otherDrive.id });

    expect(shell.drives.map((d) => d.id)).not.toContain(otherDrive.id);
    expect(shell.driveMembers.some((m) => m.driveId === otherDrive.id)).toBe(false);
    // activeDrive must NOT expose the full tree either — the user has no shell
    // relationship with this drive.
    expect(shell.activeDrive).toBeUndefined();
  });

  it('does NOT surface a drive in the shell for a pending (unaccepted) member', async () => {
    const callerUser = await factories.createUser();
    const ownerUser = await factories.createUser();
    const pendingDrive = await factories.createDrive(ownerUser.id, { name: 'Invite Pending' });
    await factories.createDriveMember(pendingDrive.id, callerUser.id, {
      role: 'ADMIN',
      acceptedAt: null,
    });

    const shell = await loadAppShell(credentialActor(callerUser.id, null));

    expect(shell.drives.map((d) => d.id)).not.toContain(pendingDrive.id);
    expect(shell.driveMembers.some((m) => m.driveId === pendingDrive.id)).toBe(false);
  });

  it('includes the active drive page tree when activeDriveId is provided', async () => {
    const callerUser = await factories.createUser();
    const drive = await factories.createDrive(callerUser.id);
    const folder = await factories.createPage(drive.id, { type: 'FOLDER', position: 0 });
    const child = await factories.createPage(drive.id, {
      type: 'DOCUMENT',
      parentId: folder.id,
      position: 1,
    });
    // Trashed page should NOT appear in the tree.
    await factories.createPage(drive.id, { isTrashed: true, trashedAt: new Date() });

    const shell = await loadAppShell(credentialActor(callerUser.id, null), { activeDriveId: drive.id });

    expect(shell.activeDrive?.driveId).toBe(drive.id);
    const treeIds = shell.activeDrive?.tree.map((n) => n.id).sort() ?? [];
    expect(treeIds).toEqual([folder.id, child.id].sort());
  });

  it('lists only the pages a member can view, one below a page they cannot view at the root', async () => {
    const owner = await factories.createUser();
    const member = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    await factories.createDriveMember(drive.id, member.id, { role: 'MEMBER', acceptedAt: new Date() });
    const open = await factories.createPage(drive.id, { type: 'FOLDER' });
    const openChild = await factories.createPage(drive.id, { type: 'DOCUMENT', parentId: open.id });
    const closed = await factories.createPage(drive.id, { type: 'FOLDER', isPrivate: true });
    const shared = await factories.createPage(drive.id, { type: 'DOCUMENT', parentId: closed.id, isPrivate: true });
    await factories.createPagePermission(shared.id, member.id, { canView: true });

    const treeOf = async (userId: string) => new Map(
      (await loadAppShell(credentialActor(userId, null), { activeDriveId: drive.id })).activeDrive?.tree.map((n) => [n.id, n.parentId]),
    );
    expect(await treeOf(member.id)).toEqual(new Map([[open.id, null], [openChild.id, open.id], [shared.id, null]]));
    expect(await treeOf(owner.id)).toEqual(new Map([[open.id, null], [openChild.id, open.id], [closed.id, null], [shared.id, closed.id]]));
  });

  it('omits activeDrive when the user has no access to the requested drive', async () => {
    const callerUser = await factories.createUser();
    const stranger = await factories.createUser();
    const otherDrive = await factories.createDrive(stranger.id);
    await factories.createPage(otherDrive.id);

    const shell = await loadAppShell(credentialActor(callerUser.id, null), { activeDriveId: otherDrive.id });

    expect(shell.activeDrive).toBeUndefined();
  });

  it('includes the current page payload when currentPageId is provided', async () => {
    const callerUser = await factories.createUser();
    const drive = await factories.createDrive(callerUser.id);
    const page = await factories.createPage(drive.id, { type: 'DOCUMENT', title: 'Hello' });

    const shell = await loadAppShell(credentialActor(callerUser.id, null), { currentPageId: page.id });

    expect(shell.currentPage?.page.id).toBe(page.id);
    expect(shell.currentPage?.page.title).toBe('Hello');
    expect(shell.currentPage?.breadcrumb.length).toBeGreaterThan(0);
    expect(shell.currentPage?.breadcrumb[shell.currentPage.breadcrumb.length - 1].id).toBe(page.id);
  });

  it('throws when the caller user does not exist', async () => {
    await expect(loadAppShell(credentialActor('does-not-exist', null))).rejects.toThrow(/user not found/);
  });

  describe('org drives (B7c)', () => {
    afterEach(async () => {
      await cleanupNorthwind();
    }, 120_000);

    const shellDrives = async (userId: string) =>
      (await loadAppShell(credentialActor(userId, null))).drives.map((d) => `${d.name}:${d.role}:${d.isOwned ? 'owned' : 'joined'}`).sort();

    it('DRV-5 (partial) X-6 (partial) the shell lists what the org-aware member-drive set lists: an implicit Open member with no row, never a stale org row, and the lead of an org drive owns it', async () => {
      const f = await northwind();

      expect(await shellDrives(f.people.nina.id)).toEqual(['Marcus Notes:ADMIN:joined', 'Product:MEMBER:joined']);
      expect(await shellDrives(f.people.dana.id)).toEqual(['Acme Wiki:OWNER:owned', 'Marcus Notes:MEMBER:joined']);
      expect(await shellDrives(f.people.marcus.id)).toEqual(['Marcus Notes:OWNER:owned', 'Product:MEMBER:joined']);
      expect(await shellDrives(f.people.priya.id)).toEqual(['Product:ADMIN:joined']);
      expect(await shellDrives(f.people.lena.id)).toEqual(['Customer Research:OWNER:owned', 'Finance:OWNER:owned', 'Product:OWNER:owned']);
    });
  });
});
