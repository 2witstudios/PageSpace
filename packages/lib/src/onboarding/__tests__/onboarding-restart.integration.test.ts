/**
 * restartOnboarding, getDriveInvitation and the "How to build here" page against real
 * Postgres (ONB-2.7, ONB-2.9, ONB-3.1).
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one
 * (ALLOW_SKIP_DB_TESTS=1 opts out).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { driveMembers } from '@pagespace/db/schema/members';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { getDriveInvitation } from '../drive-invitation';
import { provisionHomeDriveIfNeeded } from '../home-drive';
import { HOW_TO_BUILD_TITLE } from '../how-to-build-page';
import { getOnboardingState } from '../onboarding-state';
import { restartOnboarding } from '../restart-onboarding';

let dbAvailable = false;
const userIds: string[] = [];

const newUser = async (name = 'Sam Rivera') => {
  const user = await factories.createUser({ name, onboardingCompletedAt: null });
  userIds.push(user.id);
  return user.id;
};

const titles = async (driveId: string) =>
  (await db.select({ title: pages.title }).from(pages).where(and(eq(pages.driveId, driveId), eq(pages.isTrashed, false)))).map((page) => page.title);

describe('first run (Postgres)', () => {
  beforeAll(async () => {
    try {
      await db.select().from(users).limit(1);
      dbAvailable = true;
    } catch (error) {
      requireDb('onboarding-restart.integration.test.ts', error);
    }
  });

  afterAll(async () => {
    if (userIds.length === 0) return;
    await deleteDrives(inArray(drives.ownerId, userIds));
    await db.delete(users).where(inArray(users.id, userIds));
  });

  it('given the switch is on for them, a new Home should hold the page and no Getting Started folder', async () => {
    if (!dbAvailable) return;
    const userId = await newUser();
    await db.insert(featureFlagUserOverrides).values({ flagKey: 'first_conversation', userId, enabled: true, updatedAt: new Date() });
    const { driveId } = await provisionHomeDriveIfNeeded(userId);
    const held = await titles(driveId);
    expect(held).toContain(HOW_TO_BUILD_TITLE);
    expect(held).not.toContain('Getting Started');
  });

  it('given an account that already finished, restarting should begin again, keep what they made, and add the page once', async () => {
    if (!dbAvailable) return;
    const userId = await newUser();
    const { driveId } = await provisionHomeDriveIfNeeded(userId);
    const before = await titles(driveId);
    expect(before).toContain('Getting Started');
    const conversationId = createId();
    await db.insert(conversations).values({ id: conversationId, userId, type: 'global', isActive: true });
    await db.update(users).set({ onboardingCompletedAt: new Date(), onboardingConversationId: conversationId }).where(eq(users.id, userId));

    expect(await restartOnboarding(userId)).toBe(true);
    expect(await restartOnboarding(userId)).toBe(true);

    expect(await getOnboardingState(userId)).toEqual({ completed: false, conversationId: null });
    expect((await titles(driveId)).sort()).toEqual([...before, HOW_TO_BUILD_TITLE].sort());
    expect(await db.select({ active: conversations.isActive }).from(conversations).where(eq(conversations.id, conversationId))).toEqual([{ active: true }]);
  });

  it('given nobody by that id, should say so', async () => {
    if (!dbAvailable) return;
    expect(await restartOnboarding(createId())).toBe(false);
  });

  it('should name who added someone to a drive, and nobody for their own, an unaccepted, an org-made, a page-only (guest) or an unknown one', async () => {
    if (!dbAvailable) return;
    const dana = await newUser('Dana');
    const sam = await newUser();
    const drive = await factories.createDrive(dana);
    const pending = await factories.createDrive(dana);
    const pageOnly = await factories.createDrive(dana);
    const orgMade = await factories.createDrive(dana);
    const own = await factories.createDrive(sam);
    await db.insert(driveMembers).values([
      { driveId: drive.id, userId: sam, role: 'MEMBER', invitedBy: dana, acceptedAt: new Date() },
      { driveId: pending.id, userId: sam, role: 'MEMBER', invitedBy: dana },
      { driveId: pageOnly.id, userId: sam, role: 'GUEST', invitedBy: dana, acceptedAt: new Date() },
      { driveId: orgMade.id, userId: sam, role: 'MEMBER', source: 'org', invitedBy: dana, acceptedAt: new Date() },
    ]);
    expect(await getDriveInvitation(sam, orgMade.id)).toBeNull();
    expect(await getDriveInvitation(sam, drive.id)).toEqual({ invitedBy: 'Dana' });
    expect(await getDriveInvitation(sam, pending.id)).toBeNull();
    expect(await getDriveInvitation(sam, pageOnly.id)).toBeNull();
    expect(await getDriveInvitation(sam, own.id)).toBeNull();
    expect(await getDriveInvitation(dana, drive.id)).toBeNull();
    expect(await getDriveInvitation(sam, createId())).toBeNull();
  });
});
