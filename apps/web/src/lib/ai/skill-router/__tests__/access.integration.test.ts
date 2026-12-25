// @vitest-environment node
/**
 * Which organizations keep a person's messages from the skill router, against
 * real rows. Requires DATABASE_URL → a migrated Postgres.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { calendarEventDrives, calendarEvents, eventAttendees } from '@pagespace/db/schema/calendar';
import { drives } from '@pagespace/db/schema/core';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { ensureTestDb } from '@/test/ensure-test-db';
import { hasModelRestrictingOrg } from '../access';

const RESTRICTING = { providerAllowlist: ['openrouter'] };
let personId: string;
let orgOwnerId: string;
let orgId: string;
let orgDriveId: string;

const reaches = (contentDriveIds: string[] = [], agentPageId?: string) =>
  hasModelRestrictingOrg({ userId: personId, agentPageId, contentDriveIds });
const orgEvent = async (createdById = orgOwnerId) => {
  const [event] = await db
    .insert(calendarEvents)
    .values({ driveId: orgDriveId, createdById, title: 'Planning', startAt: new Date(), endAt: new Date() })
    .returning();
  return event.id;
};

const setPolicies = (policies: Record<string, unknown>) =>
  db.update(organizations).set({ policies }).where(eq(organizations.id, orgId));

beforeAll(ensureTestDb);
beforeEach(async () => {
  [personId, orgOwnerId] = (await factories.createUsers(2)).map(({ id }) => id);
  const [org] = await db
    .insert(organizations)
    .values({ name: 'Org', slug: `org-${createId()}`, ownerId: orgOwnerId, policies: RESTRICTING })
    .returning();
  orgId = org.id;
  await db.insert(orgMembers).values({ orgId, userId: orgOwnerId, role: 'OWNER' });
  orgDriveId = (await factories.createDrive(orgOwnerId, { orgId })).id;
});
afterEach(async () => {
  await deleteDrives(eq(drives.orgId, orgId));
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(inArray(users.id, [personId, orgOwnerId]));
});

const REACH: [string, () => Promise<unknown>][] = [
  ['they are a member of the org, in none of its drives', () => db.insert(orgMembers).values({ orgId, userId: personId, role: 'MEMBER' })],
  ['they are a guest in one of its drives', () => factories.createDriveMember(orgDriveId, personId)],
  ['one of its pages was shared with them', async () => factories.createPagePermission((await factories.createPage(orgDriveId)).id, personId)],
  ['they own one of its drives', () => db.update(drives).set({ ownerId: personId }).where(eq(drives.id, orgDriveId))],
  ['they made an event in one of its drives', () => orgEvent(personId)],
  ['they attend an event of one of its drives', async () => db.insert(eventAttendees).values({ eventId: await orgEvent(), userId: personId })],
  ['an event of one of its drives is shared into a drive of theirs', async () =>
    db.insert(calendarEventDrives).values({ eventId: await orgEvent(), driveId: (await factories.createDrive(personId)).id })],
];

describe('hasModelRestrictingOrg', () => {
  it.each(REACH)('counts a restricting org when %s', async (_label, reach) => {
    expect(await reaches()).toBe(false);
    await reach();
    expect(await reaches()).toBe(true);
  });

  it('counts the org of a drive the answering agent was added to', async () => {
    const agent = await factories.createPage((await factories.createDrive(personId)).id, { type: 'AI_CHAT' });
    expect(await reaches([], agent.id)).toBe(false);
    await db.insert(driveAgentMembers).values({ driveId: orgDriveId, agentPageId: agent.id });
    expect(await reaches([], agent.id)).toBe(true);
    expect(await reaches()).toBe(false);
  });

  it('counts the org of a drive this turn carries', async () => {
    expect(await reaches([orgDriveId])).toBe(true);
  });

  it.each([
    [{ modelAllowlist: ['typesafe/jev-1.14'] }, true],
    [{ providerAllowlist: [] }, true],
    [{}, false],
  ])('policies %j restrict: %s', async (policies, expected) => {
    await setPolicies(policies);
    expect(await reaches([orgDriveId])).toBe(expected);
  });
});
