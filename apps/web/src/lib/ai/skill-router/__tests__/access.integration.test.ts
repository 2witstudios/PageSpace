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
import { drives } from '@pagespace/db/schema/core';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { factories } from '@pagespace/db/test/factories';
import { ensureTestDb } from '@/test/ensure-test-db';
import { hasModelRestrictingOrg } from '../access';

const RESTRICTING = { providerAllowlist: ['openrouter'] };
let personId: string;
let orgOwnerId: string;
let orgId: string;
let orgDriveId: string;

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
  await db.delete(drives).where(eq(drives.orgId, orgId));
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(inArray(users.id, [personId, orgOwnerId]));
});

const REACH: [string, () => Promise<unknown>][] = [
  ['they are a member of the org, in none of its drives', () => db.insert(orgMembers).values({ orgId, userId: personId, role: 'MEMBER' })],
  ['they are a guest in one of its drives', () => factories.createDriveMember(orgDriveId, personId)],
  ['one of its pages was shared with them', async () => factories.createPagePermission((await factories.createPage(orgDriveId)).id, personId)],
  ['they own one of its drives', () => db.update(drives).set({ ownerId: personId }).where(eq(drives.id, orgDriveId))],
];

describe('hasModelRestrictingOrg', () => {
  it.each(REACH)('counts a restricting org when %s', async (_label, reach) => {
    expect(await hasModelRestrictingOrg(personId, [])).toBe(false);
    await reach();
    expect(await hasModelRestrictingOrg(personId, [])).toBe(true);
  });

  it('counts the org of a drive this turn carries', async () => {
    expect(await hasModelRestrictingOrg(personId, [orgDriveId])).toBe(true);
  });

  it.each([
    [{ modelAllowlist: ['typesafe/jev-1.14'] }, true],
    [{ providerAllowlist: [] }, true],
    [{}, false],
  ])('policies %j restrict: %s', async (policies, expected) => {
    await setPolicies(policies);
    expect(await hasModelRestrictingOrg(personId, [orgDriveId])).toBe(expected);
  });
});
