import { describe, it, expect, beforeEach } from 'vitest'
import {
  getUserAccessLevel,
  canUserViewPage,
  canUserEditPage,
  canUserSharePage,
  canUserDeletePage,
} from '../permissions/permissions'
import { factories } from '@pagespace/db/test/factories'
import { deleteDrives } from '@pagespace/db/test/cleanup'
import { db } from '@pagespace/db/db';
import { eq, and } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { pagePermissions, driveMembers } from '@pagespace/db/schema/members';
import { createId } from '@paralleldrive/cuid2'
import { credentialActor } from '../permissions/access-actor';

describe('permissions system', () => {
  let testUser: Awaited<ReturnType<typeof factories.createUser>>
  let otherUser: Awaited<ReturnType<typeof factories.createUser>>
  let testDrive: Awaited<ReturnType<typeof factories.createDrive>>
  let testPage: Awaited<ReturnType<typeof factories.createPage>>

  beforeEach(async () => {
    // Delete in foreign key order to avoid deadlocks from cascade contention
    await db.delete(pagePermissions)
    await db.delete(pages)
    await db.delete(driveMembers)
    await deleteDrives(undefined)
    await db.delete(users)

    testUser = await factories.createUser()
    otherUser = await factories.createUser()
    testDrive = await factories.createDrive(testUser.id)
    testPage = await factories.createPage(testDrive.id)
  })

  describe('getUserAccessLevel', () => {
    it('grants full access to drive owner', async () => {
      const access = await getUserAccessLevel(credentialActor(testUser.id, null), testPage.id)

      expect(access).toEqual({
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
      })
    })

    it('returns null for user with no permissions', async () => {
      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id)
      expect(access).toBeNull()
    })

    it('returns specific permissions when granted', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id)

      expect(access).toEqual({
        canView: true,
        canEdit: true,
        canShare: false,
        canDelete: false,
      })
    })

    it('returns null for non-existent page (valid CUID2)', async () => {
      // Use a valid CUID2 that doesn't exist in DB
      const nonExistentPageId = createId()
      const access = await getUserAccessLevel(credentialActor(testUser.id, null), nonExistentPageId)
      expect(access).toBeNull()
    })

    describe('ID validation', () => {
      it('an empty userId cannot even become an actor, so it never reaches the resolver', () => {
        expect(() => credentialActor('', null)).toThrow()
      })

      it('returns null for empty pageId', async () => {
        const access = await getUserAccessLevel(credentialActor(testUser.id, null), '')
        expect(access).toBeNull()
      })

      it('returns null for non-UUID userId', async () => {
        const access = await getUserAccessLevel(credentialActor('not-a-uuid', null), testPage.id)
        expect(access).toBeNull()
      })

      it('returns null for non-UUID pageId', async () => {
        const access = await getUserAccessLevel(credentialActor(testUser.id, null), 'not-a-uuid')
        expect(access).toBeNull()
      })

      it('returns null for excessively long userId', async () => {
        const longId = 'a'.repeat(1000)
        const access = await getUserAccessLevel(credentialActor(longId, null), testPage.id)
        expect(access).toBeNull()
      })

      it('returns null for excessively long pageId', async () => {
        const longId = 'a'.repeat(1000)
        const access = await getUserAccessLevel(credentialActor(testUser.id, null), longId)
        expect(access).toBeNull()
      })

      it('a null userId cannot even become an actor, so it never reaches the resolver', () => {
        expect(() => credentialActor(null as unknown as string, null)).toThrow()
      })

      it('returns null for undefined pageId', async () => {
        const access = await getUserAccessLevel(credentialActor(testUser.id, null), undefined as unknown as string)
        expect(access).toBeNull()
      })
    })

    it('grants full access to drive owner even with explicit lower permissions', async () => {
      // Create explicit permission with limited access
      await factories.createPagePermission(
        testPage.id,
        testUser.id,
        { canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: otherUser.id }
      )

      // Drive owner should still have full access
      const access = await getUserAccessLevel(credentialActor(testUser.id, null), testPage.id)

      expect(access).toEqual({
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
      })
    })

    it('grants full access to drive admin', async () => {
      // Add otherUser as admin to the drive
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'ADMIN' })

      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id)

      expect(access).toEqual({
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
      })
    })

    it('grants full access to drive admin even with explicit lower permissions', async () => {
      // Add otherUser as admin to the drive
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'ADMIN' })

      // Create explicit permission with limited access
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      // Drive admin should still have full access (admin overrides explicit permissions)
      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id)

      expect(access).toEqual({
        canView: true,
        canEdit: true,
        canShare: true,
        canDelete: true,
      })
    })

    it('grants read-only access to regular drive members on non-private pages', async () => {
      // Add otherUser as regular member (not admin) to the drive
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'MEMBER' })

      // Regular member gets default read-only access on non-private pages (Discord @everyone model)
      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id)
      expect(access).toEqual({
        canView: true,
        canEdit: false,
        canShare: false,
        canDelete: false,
      })
    })

    it('denies access to regular drive members on private pages', async () => {
      // Add otherUser as regular member (not admin) to the drive
      await factories.createDriveMember(testDrive.id, otherUser.id, { role: 'MEMBER' })

      // Create a private page
      const privatePage = await factories.createPage(testDrive.id, { isPrivate: true })

      // Regular member cannot access private pages without explicit grant
      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), privatePage.id)
      expect(access).toBeNull()
    })
  })

  describe('canUserViewPage', () => {
    it('returns true for drive owner', async () => {
      const canView = await canUserViewPage(credentialActor(testUser.id, null), testPage.id)
      expect(canView).toBe(true)
    })

    it('returns false for user without permissions', async () => {
      const canView = await canUserViewPage(credentialActor(otherUser.id, null), testPage.id)
      expect(canView).toBe(false)
    })

    it('returns true for user with view permission', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      const canView = await canUserViewPage(credentialActor(otherUser.id, null), testPage.id)
      expect(canView).toBe(true)
    })

    it('returns false for non-existent page (valid CUID2)', async () => {
      const nonExistentPageId = createId()
      const canView = await canUserViewPage(credentialActor(testUser.id, null), nonExistentPageId)
      expect(canView).toBe(false)
    })

    it('returns false for invalid pageId', async () => {
      const canView = await canUserViewPage(credentialActor(testUser.id, null), 'invalid')
      expect(canView).toBe(false)
    })
  })

  describe('canUserEditPage', () => {
    it('returns true for drive owner', async () => {
      const canEdit = await canUserEditPage(credentialActor(testUser.id, null), testPage.id)
      expect(canEdit).toBe(true)
    })

    it('returns false for user without permissions', async () => {
      const canEdit = await canUserEditPage(credentialActor(otherUser.id, null), testPage.id)
      expect(canEdit).toBe(false)
    })

    it('returns true for user with edit permission', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      const canEdit = await canUserEditPage(credentialActor(otherUser.id, null), testPage.id)
      expect(canEdit).toBe(true)
    })

    it('returns false for user with only view permission', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      const canEdit = await canUserEditPage(credentialActor(otherUser.id, null), testPage.id)
      expect(canEdit).toBe(false)
    })
  })

  describe('canUserSharePage', () => {
    it('returns true for drive owner', async () => {
      const canShare = await canUserSharePage(credentialActor(testUser.id, null), testPage.id)
      expect(canShare).toBe(true)
    })

    it('returns false for user without permissions', async () => {
      const canShare = await canUserSharePage(credentialActor(otherUser.id, null), testPage.id)
      expect(canShare).toBe(false)
    })

    it('returns true for user with share permission', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: true, canDelete: false, grantedBy: testUser.id }
      )

      const canShare = await canUserSharePage(credentialActor(otherUser.id, null), testPage.id)
      expect(canShare).toBe(true)
    })

    it('returns false for user with edit but not share permission', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      const canShare = await canUserSharePage(credentialActor(otherUser.id, null), testPage.id)
      expect(canShare).toBe(false)
    })
  })

  describe('canUserDeletePage', () => {
    it('returns true for drive owner', async () => {
      const canDelete = await canUserDeletePage(credentialActor(testUser.id, null), testPage.id)
      expect(canDelete).toBe(true)
    })

    it('returns false for user without permissions', async () => {
      const canDelete = await canUserDeletePage(credentialActor(otherUser.id, null), testPage.id)
      expect(canDelete).toBe(false)
    })

    it('returns true for user with delete permission', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: true, canDelete: true, grantedBy: testUser.id }
      )

      const canDelete = await canUserDeletePage(credentialActor(otherUser.id, null), testPage.id)
      expect(canDelete).toBe(true)
    })

    it('returns false for user with edit but not delete permission', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      const canDelete = await canUserDeletePage(credentialActor(otherUser.id, null), testPage.id)
      expect(canDelete).toBe(false)
    })
  })

  describe('permission records via factory', () => {
    it('creates new permission record', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id)
      expect(access?.canView).toBe(true)
      expect(access?.canEdit).toBe(true)
      expect(access?.canShare).toBe(false)
      expect(access?.canDelete).toBe(false)
    })

    it('grants delete permission when explicitly specified', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: true, canDelete: true, grantedBy: testUser.id }
      )

      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id)
      expect(access?.canDelete).toBe(true)
    })

    it('allows granting minimal permissions (view-only)', async () => {
      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id)
      expect(access?.canView).toBe(true)
      expect(access?.canEdit).toBe(false)
      expect(access?.canShare).toBe(false)
      expect(access?.canDelete).toBe(false)
    })

    it('permission deletion does not affect other users', async () => {
      const thirdUser = await factories.createUser()

      await factories.createPagePermission(
        testPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      await factories.createPagePermission(
        testPage.id,
        thirdUser.id,
        { canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      // Delete otherUser's permission directly
      await db.delete(pagePermissions).where(
        and(
          eq(pagePermissions.pageId, testPage.id),
          eq(pagePermissions.userId, otherUser.id)
        )
      )

      const otherAccess = await getUserAccessLevel(credentialActor(otherUser.id, null), testPage.id)
      const thirdAccess = await getUserAccessLevel(credentialActor(thirdUser.id, null), testPage.id)

      expect(otherAccess).toBeNull()
      expect(thirdAccess).not.toBeNull()
      expect(thirdAccess?.canView).toBe(true)
    })
  })

  describe('permission inheritance (should not exist)', () => {
    it('does not inherit permissions from parent pages', async () => {
      const parentPage = await factories.createPage(testDrive.id, { type: 'FOLDER' })
      const childPage = await factories.createPage(testDrive.id, { parentId: parentPage.id })

      await factories.createPagePermission(
        parentPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      // Child page should not inherit parent permissions
      const childAccess = await getUserAccessLevel(credentialActor(otherUser.id, null), childPage.id)
      expect(childAccess).toBeNull()
    })
  })

  describe('edge cases', () => {
    it('handles permission checks for trashed pages', async () => {
      const trashedPage = await factories.createPage(testDrive.id, {
        isTrashed: true,
        trashedAt: new Date()
      })

      await factories.createPagePermission(
        trashedPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), trashedPage.id)
      expect(access).not.toBeNull()
      expect(access?.canView).toBe(true)
    })

    it('handles permission checks for different page types', async () => {
      const aiChatPage = await factories.createPage(testDrive.id, {
        type: 'AI_CHAT',
        aiProvider: 'openrouter',
        aiModel: 'anthropic/claude-3-sonnet'
      })

      await factories.createPagePermission(
        aiChatPage.id,
        otherUser.id,
        { canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: testUser.id }
      )

      const access = await getUserAccessLevel(credentialActor(otherUser.id, null), aiChatPage.id)
      expect(access).not.toBeNull()
      expect(access?.canView).toBe(true)
    })
  })
})