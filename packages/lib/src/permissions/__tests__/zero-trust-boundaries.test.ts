import type { AccessActor } from '../access-actor';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages, drives } from '@pagespace/db/schema/core';
import { pagePermissions, driveMembers } from '@pagespace/db/schema/members';
import { getUserAccessLevel, canUserViewPage, canUserEditPage, canUserDeletePage, canUserSharePage } from '../permissions';
import { createId } from '@paralleldrive/cuid2';
import { automationActor, credentialActor, inDrives } from '../access-actor';

describe('Zero-Trust Permission Boundaries (Integration)', () => {
  let testUser: Awaited<ReturnType<typeof factories.createUser>>;
  let otherUser: Awaited<ReturnType<typeof factories.createUser>>;
  let testDrive: Awaited<ReturnType<typeof factories.createDrive>>;
  let testPage: Awaited<ReturnType<typeof factories.createPage>>;

  beforeEach(async () => {
    testUser = await factories.createUser();
    otherUser = await factories.createUser();
    testDrive = await factories.createDrive(testUser.id);
    testPage = await factories.createPage(testDrive.id);
  });

  afterEach(async () => {
    // Clean up only our test data to avoid interfering with parallel tests
    if (testDrive) {
      await db.delete(pagePermissions).where(eq(pagePermissions.pageId, testPage.id)).catch(() => {});
      await db.delete(pages).where(eq(pages.driveId, testDrive.id)).catch(() => {});
      await db.delete(driveMembers).where(eq(driveMembers.driveId, testDrive.id)).catch(() => {});
      await deleteDrives(eq(drives.id, testDrive.id)).catch(() => {});
    }
    if (testUser) await db.delete(users).where(eq(users.id, testUser.id)).catch(() => {});
    if (otherUser) await db.delete(users).where(eq(users.id, otherUser.id)).catch(() => {});
  });

  describe('expired permission enforcement', () => {
    it('given permission with past expiresAt, should deny access', async () => {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);

      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
        expiresAt: yesterday,
        grantedBy: testUser.id,
      });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);
      expect(result).toBeNull();
    });

    it('given permission with expiresAt in distant past, should deny access', async () => {
      const yearAgo = new Date('2020-01-01');

      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
        expiresAt: yearAgo,
        grantedBy: testUser.id,
      });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);
      expect(result).toBeNull();
    });

    it('given permission expiring at NOW boundary, should deny access', async () => {
      const now = new Date();

      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
        expiresAt: now,
        grantedBy: testUser.id,
      });

      await new Promise((resolve) => setTimeout(resolve, 50));

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);
      expect(result).toBeNull();
    });
  });

  describe('non-expired permissions honored', () => {
    it('given permission with future expiresAt, should grant access', async () => {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);

      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: true,
        canShare: false,
        canDelete: false,
        expiresAt: tomorrow,
        grantedBy: testUser.id,
      });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);

      expect(result).not.toBeNull();
      expect(result?.canView).toBe(true);
      expect(result?.canEdit).toBe(true);
      expect(result?.canShare).toBe(false);
      expect(result?.canDelete).toBe(false);
    });

    it('given permission with null expiresAt (never expires), should grant access', async () => {
      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
        expiresAt: null,
        grantedBy: testUser.id,
      });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);

      expect(result).not.toBeNull();
      expect(result?.canView).toBe(true);
      expect(result?.canEdit).toBe(true);
      expect(result?.canShare).toBe(true);
      expect(result?.canDelete).toBe(true);
    });

    it('given permission expiring far in future, should grant access', async () => {
      const nextYear = new Date();
      nextYear.setFullYear(nextYear.getFullYear() + 1);

      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: false,
        canShare: false,
        canDelete: false,
        expiresAt: nextYear,
        grantedBy: testUser.id,
      });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);

      expect(result).not.toBeNull();
      expect(result?.canView).toBe(true);
    });
  });

  describe('owner always has full access', () => {
    it('given drive owner, should have full access to all pages in drive', async () => {
      const result = await getUserAccessLevel(credentialActor(testUser.id, null), testPage.id);

      expect(result).toEqual({
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
      });
    });

    it('given drive owner with explicit lower permissions, should still have full access', async () => {
      await factories.createPagePermission(testPage.id, testUser.id, {
        canView: true,
        canEdit: false,
        canShare: false,
        canDelete: false,
        grantedBy: otherUser.id,
      });

      const result = await getUserAccessLevel(credentialActor(testUser.id, null), testPage.id);

      expect(result).toEqual({
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
      });
    });

    it('given drive owner, should access all pages regardless of type', async () => {
      const folderPage = await factories.createPage(testDrive.id, { type: 'FOLDER' });
      const aiChatPage = await factories.createPage(testDrive.id, {
        type: 'AI_CHAT',
        aiProvider: 'openrouter',
        aiModel: 'anthropic/claude-3-sonnet',
      });

      const folderAccess = await getUserAccessLevel(credentialActor(testUser.id, null), folderPage.id);
      const aiChatAccess = await getUserAccessLevel(credentialActor(testUser.id, null), aiChatPage.id);

      expect(folderAccess?.canEdit).toBe(true);
      expect(aiChatAccess?.canEdit).toBe(true);
    });
  });

  describe('non-owner denied without explicit permissions', () => {
    it('given non-owner without any permissions, should return null', async () => {
      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);
      expect(result).toBeNull();
    });

    it('given random user not in system, should return null for any page', async () => {
      const randomUserId = createId();
      const result = await getUserAccessLevel(credentialActor(randomUserId, null), testPage.id);
      expect(result).toBeNull();
    });

    it('given non-owner with view-only permission, should not have edit access', async () => {
      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: false,
        canShare: false,
        canDelete: false,
        grantedBy: testUser.id,
      });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);

      expect(result?.canView).toBe(true);
      expect(result?.canEdit).toBe(false);
      expect(result?.canShare).toBe(false);
      expect(result?.canDelete).toBe(false);
    });
  });

  describe('admin role grants full access', () => {
    it('given user with ADMIN role on drive, should have full access to all pages', async () => {
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'ADMIN' });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);

      expect(result).toEqual({
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
      });
    });

    it('given ADMIN with explicit lower permissions, should still have full access', async () => {
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'ADMIN' });

      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: false,
        canShare: false,
        canDelete: false,
        grantedBy: testUser.id,
      });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);

      expect(result).toEqual({
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
      });
    });

    it('given ADMIN, should have access to all pages in drive', async () => {
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'ADMIN' });

      const secondPage = await factories.createPage(testDrive.id);
      const thirdPage = await factories.createPage(testDrive.id);

      const access1 = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);
      const access2 = await getUserAccessLevel(credentialActor(otherUser.id, null), secondPage.id);
      const access3 = await getUserAccessLevel(credentialActor(otherUser.id, null), thirdPage.id);

      expect(access1?.canEdit).toBe(true);
      expect(access2?.canEdit).toBe(true);
      expect(access3?.canEdit).toBe(true);
    });
  });

  describe('MEMBER role — open-by-default (Discord @everyone model)', () => {
    it('given MEMBER and non-private page, should get read-only access', async () => {
      // testPage defaults to isPrivate: false (non-private)
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'MEMBER' });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);

      expect(result).toEqual({ canView: true, canEdit: false, canShare: false, canDelete: false });
    });

    it('given MEMBER and private page, should be denied', async () => {
      const privatePage = await factories.createPage(testDrive.id, { isPrivate: true });
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'MEMBER' });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), privatePage.id);

      expect(result).toBeNull();
    });

    it('given MEMBER with explicit edit grant on non-private page, explicit grant wins', async () => {
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'MEMBER' });

      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: true,
        canShare: false,
        canDelete: false,
        grantedBy: testUser.id,
      });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);

      expect(result?.canView).toBe(true);
      expect(result?.canEdit).toBe(true);
      expect(result?.canShare).toBe(false);
      expect(result?.canDelete).toBe(false);
    });

    it('given MEMBER with explicit grant on one page, can also read other non-private pages', async () => {
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'MEMBER' });

      const secondPage = await factories.createPage(testDrive.id);  // non-private by default

      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: true,
        canShare: false,
        canDelete: false,
        grantedBy: testUser.id,
      });

      // testPage: explicit grant → canEdit
      const access1 = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);
      // secondPage: MEMBER default → canView only
      const access2 = await getUserAccessLevel(credentialActor(otherUser.id, null), secondPage.id);

      expect(access1?.canView).toBe(true);
      expect(access1?.canEdit).toBe(true);
      expect(access2?.canView).toBe(true);
      expect(access2?.canEdit).toBe(false);
    });

    it('given MEMBER with explicit grant on private page, can read it', async () => {
      const privatePage = await factories.createPage(testDrive.id, { isPrivate: true });
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'MEMBER' });

      await factories.createPagePermission(privatePage.id, otherUser.id, {
        canView: true,
        canEdit: false,
        canShare: false,
        canDelete: false,
        grantedBy: testUser.id,
      });

      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), privatePage.id);

      expect(result?.canView).toBe(true);
      expect(result?.canEdit).toBe(false);
    });

    it('given non-member with no permissions, cannot read non-private page', async () => {
      // otherUser has no drive membership at all
      const result = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);

      expect(result).toBeNull();
    });
  });

  describe('input validation boundary', () => {
    // The actor type makes a bad user id unrepresentable at compile time, and credentialActor refuses an empty one;
    // an actor forged past both (an untyped caller) still meets the runtime id validation.
    const malformedActor = (userId: unknown) => ({ via: 'credential', userId, authentication: null }) as unknown as AccessActor;

    it('an actor with no user cannot be constructed', () => {
      expect(() => credentialActor('', null)).toThrow();
    });

    it('given null userId, should deny access', async () => {
      const result = await getUserAccessLevel(malformedActor(null), testPage.id);
      expect(result).toBeNull();
    });

    it('given undefined userId, should deny access', async () => {
      const result = await getUserAccessLevel(malformedActor(undefined), testPage.id);
      expect(result).toBeNull();
    });

    it('given empty string userId, should deny access', async () => {
      const result = await getUserAccessLevel(malformedActor(''), testPage.id);
      expect(result).toBeNull();
    });

    it('given SQL injection attempt in userId, should deny access safely', async () => {
      const result = await getUserAccessLevel(credentialActor("'; DROP TABLE users; --", null), testPage.id);
      expect(result).toBeNull();
    });

    it('given null pageId, should deny access', async () => {
      const result = await getUserAccessLevel(credentialActor(testUser.id, null), null);
      expect(result).toBeNull();
    });

    it('given empty string pageId, should deny access', async () => {
      const result = await getUserAccessLevel(credentialActor(testUser.id, null), '');
      expect(result).toBeNull();
    });

    it('given numeric input for userId, should deny access', async () => {
      const result = await getUserAccessLevel(malformedActor(12345), testPage.id);
      expect(result).toBeNull();
    });

    it('given object input for pageId, should deny access', async () => {
      const result = await getUserAccessLevel(credentialActor(testUser.id, null), { $ne: '' });
      expect(result).toBeNull();
    });

    it('given excessively long userId, should deny access', async () => {
      const longId = 'a'.repeat(1000);
      const result = await getUserAccessLevel(credentialActor(longId, null), testPage.id);
      expect(result).toBeNull();
    });

    it('given excessively long pageId, should deny access', async () => {
      const longId = 'a'.repeat(1000);
      const result = await getUserAccessLevel(credentialActor(testUser.id, null), longId);
      expect(result).toBeNull();
    });
  });

  describe('convenience functions deny by default', () => {
    it('an actor cannot be built for an empty user id, as a credential or as an automation', () => {
      expect(() => credentialActor('', null)).toThrow('An access actor needs a user');
      expect(() => automationActor('', 'zero-trust test', inDrives(testDrive.id))).toThrow('An access actor needs a user');
    });

    it('every convenience function denies an actor whose user does not exist', async () => {
      const ghost = credentialActor(`ghost_${createId()}`, null);
      expect(await canUserViewPage(ghost, testPage.id)).toBe(false);
      expect(await canUserEditPage(ghost, testPage.id)).toBe(false);
      expect(await canUserSharePage(ghost, testPage.id)).toBe(false);
      expect(await canUserDeletePage(ghost, testPage.id)).toBe(false);
    });

    it('an automation actor for a user that does not exist is denied too, even scoped to the page\'s own drive', async () => {
      const ghost = automationActor(`ghost_${createId()}`, 'zero-trust test', inDrives(testDrive.id));
      expect(await canUserViewPage(ghost, testPage.id)).toBe(false);
      expect(await canUserEditPage(ghost, testPage.id)).toBe(false);
    });

    it('canUserViewPage returns false for user without permissions', async () => {
      const result = await canUserViewPage(credentialActor(otherUser.id, null), testPage.id);
      expect(result).toBe(false);
    });

    it('canUserViewPage returns true for user with view permission', async () => {
      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: false,
        canShare: false,
        canDelete: false,
        grantedBy: testUser.id,
      });

      const result = await canUserViewPage(credentialActor(otherUser.id, null), testPage.id);
      expect(result).toBe(true);
    });
  });

  describe('non-existent resource handling', () => {
    it('given non-existent page (valid CUID2), should return null', async () => {
      const nonExistentPageId = createId();
      const result = await getUserAccessLevel(credentialActor(testUser.id, null), nonExistentPageId);
      expect(result).toBeNull();
    });

    it('given non-existent page, canUserViewPage returns false', async () => {
      const nonExistentPageId = createId();
      const result = await canUserViewPage(credentialActor(testUser.id, null), nonExistentPageId);
      expect(result).toBe(false);
    });

    it('given non-existent user but valid page, should return null', async () => {
      const nonExistentUserId = createId();
      const result = await getUserAccessLevel(credentialActor(nonExistentUserId, null), testPage.id);
      expect(result).toBeNull();
    });
  });

  describe('permission revocation scenarios', () => {
    it('given permission deleted from DB, should deny access', async () => {
      const permission = await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: true,
        canShare: false,
        canDelete: false,
        grantedBy: testUser.id,
      });

      const beforeRevoke = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);
      expect(beforeRevoke?.canView).toBe(true);

      await db.delete(pagePermissions).where(eq(pagePermissions.id, permission.id));

      const afterRevoke = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);
      expect(afterRevoke).toBeNull();
    });

    it('given permission expired after initial grant, should deny access', async () => {
      const expiresIn500ms = new Date(Date.now() + 500);

      await factories.createPagePermission(testPage.id, otherUser.id, {
        canView: true,
        canEdit: true,
        canShare: false,
        canDelete: false,
        expiresAt: expiresIn500ms,
        grantedBy: testUser.id,
      });

      const beforeExpiry = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);
      expect(beforeExpiry?.canView).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 700));

      const afterExpiry = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id);
      expect(afterExpiry).toBeNull();
    });
  });
});
